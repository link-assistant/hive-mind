/**
 * Idle-only Formal AI image updates with non-destructive memory migration
 * (issue #2146, PR #2147 review).
 *
 * The maintainer asked for three things this module owns:
 *
 *   - "Auto update formal-ai docker container when no formal-ai tasks running."
 *   - "When stopped and new version available update to latest."
 *   - "In hive mind docker only initial version of formal-ai should be pinned."
 *
 * The safety property that makes an unattended update acceptable is Formal AI
 * 0.336.0's persisted-memory upgrade contract (formal-ai#982). Every update
 * follows the same sequence upstream validates in its own container fixture:
 *
 *   pull → compare digests → preflight (`memory upgrade-status`, side-effect
 *   free) → `memory migrate --backup --receipt` → boot the new image and
 *   assert `/health` reports compatible memory → stop again.
 *
 * If any step after the migration fails, the byte-exact backup named in the
 * receipt is restored, its SHA-256 is compared against `original_sha256`, and
 * the previous image stays in service. An update therefore either completes or
 * leaves memory exactly as it was; it can never half-migrate.
 *
 * The sidecar is left *stopped* on success, because "stop the container when no
 * formal-ai tasks are running" still applies — the boot is a verification step,
 * not a deployment.
 *
 * Issue #2305 made the whole thing conditional on Formal AI actually being
 * used. An update now only runs when:
 *
 *   - a Formal AI task held a lease within the unload window
 *     (`HIVE_MIND_FORMAL_AI_UNLOAD_AFTER`, default 5h) **and** the image is
 *     still on the host — or the operator opted into the old eager behaviour
 *     with `HIVE_MIND_FORMAL_AI_PREFETCH=true`;
 *   - the image is a Formal AI image the updater can refresh: a host whose
 *     Formal AI is served by the Hive Mind image holds no such image, so it
 *     downloads nothing until a task pulls one (issue #3208);
 *   - a task has used Formal AI since the last accepted update, so an idle
 *     host does not keep pulling and accepting releases nobody runs
 *     (issue #3208);
 *   - the last check is older than `HIVE_MIND_FORMAL_AI_UPDATE_CHECK_INTERVAL`
 *     (default 1h);
 *   - the registry's manifest digest differs from the local one. The registry
 *     is asked first (`docker buildx imagetools inspect`, then `docker
 *     manifest inspect`); only when neither can answer does the updater fall
 *     back to a pull to find out.
 *
 * After a verified update the superseded image is removed, so a host never
 * accumulates one 24 GB build per release.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 * @see https://github.com/link-assistant/hive-mind/issues/2305
 * @see https://github.com/link-assistant/formal-ai/issues/982
 */

import fs from 'node:fs';
import { dockerErrorMessage } from '../docker/sidecar.mjs';
import { confirmedDockerResult } from '../docker/receipt.mjs';

import { dockerExecFileAsync, pullDockerImage } from '../docker/pull-detached.mjs';
import { classifyDockerRegistryError, describeInterruptedPullLeftovers, readAcceptedFormalAiImage, resolveFormalAiFallbackImage } from './image.mjs';
import { describeBytesFreed, readFormalAiRepoDigest, readLocalImageRepoDigests, removeFormalAiImages, resolveRemoteImageDigests } from './image-store.mjs';
import { FORMAL_AI_IMAGE_REPOSITORY, FORMAL_AI_MEMORY_MOUNT, FORMAL_AI_MEMORY_PATH, FORMAL_AI_MEMORY_VOLUME_NAME, FORMAL_AI_SIDECAR_CONTAINER_NAME, buildFormalAiSidecarRunArgs, ensureFormalAiMemoryVolume, ensureFormalAiNetwork, inspectDockerContainer, readDockerImageDigest, readFormalAiSidecarState, reconcileFormalAiSidecar, stopFormalAiSidecar, waitForFormalAiSidecarHealth, withFormalAiSidecarLock, writeFormalAiSidecarState } from './sidecar.mjs';
import { describeFormalAiUsage, formatFormalAiDuration, isFormalAiPrefetchEnabled, resolveFormalAiUpdateCheckIntervalMs } from './usage.mjs';

const execFileAsync = dockerExecFileAsync;

const DEFAULT_DOCKER_TIMEOUT_MS = 120_000;
const DEFAULT_PULL_TIMEOUT_MS = 30 * 60 * 1000;

/** The moving tag every Formal AI release publishes alongside its bare version. */
export const FORMAL_AI_UPDATE_TAG = 'latest';

/**
 * Resolve the image an update pulls.
 *
 * `HIVE_MIND_FORMAL_AI_IMAGE` is an operator pin — a deliberate choice of a
 * specific build — so it disables auto-update rather than being silently
 * overwritten.
 */
export const resolveFormalAiUpdateImage = (env = process.env) => `${FORMAL_AI_IMAGE_REPOSITORY}:${String(env.HIVE_MIND_FORMAL_AI_UPDATE_TAG || '').trim() || FORMAL_AI_UPDATE_TAG}`;

/** Auto-update is on by default and off when the operator pinned an image or opted out. */
export const isFormalAiAutoUpdateEnabled = (env = process.env) => {
  if (String(env.HIVE_MIND_FORMAL_AI_IMAGE || '').trim()) return false;
  const raw = String(env.HIVE_MIND_FORMAL_AI_AUTO_UPDATE ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'no', 'off'].includes(raw);
};

/**
 * Extract the first JSON object in a command's output.
 *
 * The published image's DinD entrypoint can print its own banner before the
 * command runs, so the payload is not always the whole of stdout.
 */
export const parseJsonBlock = text => {
  const raw = String(text ?? '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Expected a JSON object in Formal AI output but found none');
  return JSON.parse(raw.slice(start, end + 1));
};

/** `parseJsonBlock` for output that is allowed to contain no JSON at all. */
export const tryParseJsonBlock = text => {
  try {
    return parseJsonBlock(text);
  } catch {
    return null;
  }
};

/**
 * Human-readable one-liner for the two refusal shapes the memory CLI prints:
 * an upgrade status with `refusal_code`/`refusal_reason`, and a migration
 * error object with `code`/`message`.
 */
export const describeMemoryRefusal = payload => {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.error?.code || payload.error?.message) return `${payload.error.code ?? 'error'}: ${payload.error.message ?? 'no message given'}`;
  if (payload.refusal_code || payload.refusal_reason) return `${payload.refusal_code ?? 'incompatible'}: ${payload.refusal_reason ?? 'no reason given'}`;
  return null;
};

const dockerText = async (run, args, { timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) => {
  const result = await run('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  if (!confirmedDockerResult(result) || result.killed || result.signal || (result.code !== undefined && result.code !== 0)) throw Object.assign(new Error('Docker command failed'), result);
  return String(result.stdout ?? '').trim();
};

/**
 * Run one `formal-ai memory …` subcommand against the persisted-memory volume
 * using a throwaway container of the given image.
 *
 * The inner Docker daemon is skipped (`DIND_SKIP_DAEMON=1`) and the image's own
 * entrypoint is kept, so the command runs as `box` and can read the volume.
 */
export const runFormalAiMemoryCommand = async (image, memoryArgs, { run = execFileAsync, timeoutMs } = {}) => {
  const args = ['run', '--rm', '--env', 'DIND_SKIP_DAEMON=1', '--env', `FORMAL_AI_MEMORY_PATH=${FORMAL_AI_MEMORY_PATH}`, '--volume', `${FORMAL_AI_MEMORY_VOLUME_NAME}:${FORMAL_AI_MEMORY_MOUNT}`, image, 'formal-ai', 'memory', ...memoryArgs];
  try {
    const payload = parseJsonBlock(await dockerText(run, args, { timeoutMs }));
    const refusal = describeMemoryRefusal(payload);
    if (refusal || payload.error || payload.status === 'refused') throw Object.assign(new Error(refusal || 'Formal AI refused the persisted memory'), { payload });
    return payload;
  } catch (error) {
    // A refusal is *also* a documented answer: `memory upgrade-status` and
    // `memory migrate` print their JSON on stdout and only then exit nonzero.
    // Re-throwing the bare process error would discard the refusal code the
    // operator needs, so the payload travels with the failure.
    const payload = tryParseJsonBlock(error?.stdout);
    if (!payload) throw error;
    const failure = new Error(describeMemoryRefusal(payload) || error?.message || 'Formal AI refused the persisted memory');
    failure.payload = payload;
    throw failure;
  }
};

/** Byte-exact SHA-256 of a file inside the memory volume, or null when it is absent. */
export const readMemoryFileSha256 = async (image, filePath, { run = execFileAsync, timeoutMs } = {}) => {
  try {
    const raw = await dockerText(run, ['run', '--rm', '--entrypoint', 'sha256sum', '--volume', `${FORMAL_AI_MEMORY_VOLUME_NAME}:${FORMAL_AI_MEMORY_MOUNT}`, image, filePath], { timeoutMs });
    return raw.split(/\s+/)[0] || null;
  } catch {
    return null;
  }
};

/**
 * Restore the byte-exact backup recorded in a migration receipt.
 *
 * `cp` + `sync` is the rollback strategy the upgrade contract documents
 * (`rollback_strategy: "restore_backup_path"`). Success is only claimed when
 * the restored file hashes to the receipt's `original_sha256`.
 */
export const rollbackFormalAiMemory = async ({ image, receipt, run = execFileAsync, timeoutMs, log = null } = {}) => {
  const backupPath = receipt?.backup_path;
  if (!backupPath) return { restored: false, verified: false, error: 'the migration receipt named no backup path' };

  const memoryPath = FORMAL_AI_MEMORY_PATH;
  const schema = receipt.from_schema_version;
  if (receipt.memory_path !== memoryPath || !Number.isSafeInteger(schema) || schema < 0 || backupPath !== `${memoryPath}.schema-${schema}.bak` || !/^[a-f0-9]{64}$/u.test(receipt.original_sha256) || receipt.rollback_supported !== true || receipt.rollback_strategy !== 'restore_backup_path') {
    return { restored: false, verified: false, error: 'Invalid memory rollback receipt' };
  }
  const backupSha = await readMemoryFileSha256(image, backupPath, { run, timeoutMs });
  if (backupSha !== receipt.original_sha256) return { restored: false, verified: false, error: 'Unverified backup checksum' };
  try {
    // Pass paths as arguments. Stage beside the destination so a full disk
    // or interrupted copy cannot truncate the only live database.
    const restore = `set -eu; test -f "$1" && test ! -L "$1" || exit 1; tmp=$(mktemp "$2.restore.XXXXXX"); trap 'rm -f -- "$tmp"' EXIT; cp -- "$1" "$tmp"; test "$(sha256sum "$tmp" | cut -d " " -f1)" = "$3"; mv -T -- "$tmp" "$2"; sync "$2"`;
    await dockerText(run, ['run', '--rm', '--network', 'none', '--entrypoint', 'sh', '--volume', `${FORMAL_AI_MEMORY_VOLUME_NAME}:${FORMAL_AI_MEMORY_MOUNT}`, image, '-c', restore, 'sh', backupPath, memoryPath, backupSha], { timeoutMs });
  } catch (error) {
    return { restored: false, verified: false, error: dockerErrorMessage(error) };
  }

  const restoredSha = await readMemoryFileSha256(image, memoryPath, { run, timeoutMs });
  const verified = Boolean(receipt.original_sha256) && restoredSha === receipt.original_sha256;
  if (log) await log(verified ? `↩️ Formal AI memory restored byte-exactly from ${backupPath} (sha256 ${restoredSha})` : `🚨 Formal AI memory rollback could not be verified: expected sha256 ${receipt.original_sha256}, found ${restoredSha}`);
  return { restored: verified, verified, sha256: restoredSha, error: verified ? null : 'restored file did not match the receipt SHA-256' };
};

/**
 * Boot the sidecar on `image`, wait for `/health`, then stop it again.
 *
 * This is how an update proves the new binary can actually serve the migrated
 * memory before the change is accepted.
 */
const verifyImageServesMemory = async ({ image, env, fsImpl, run, timeoutMs, log, verbose, sleepImpl, healthAttempts, healthDelayMs }) => {
  await ensureFormalAiNetwork({ run, timeoutMs, log, verbose });
  const existing = await inspectDockerContainer(FORMAL_AI_SIDECAR_CONTAINER_NAME, { run, timeoutMs });
  if (existing.exists) await stopFormalAiSidecar({ env, fsImpl, run, timeoutMs, log: null, verbose, reason: 'verification restart' });

  await dockerText(run, buildFormalAiSidecarRunArgs({ image, env }), { timeoutMs });
  const health = await waitForFormalAiSidecarHealth({ run, attempts: healthAttempts, delayMs: healthDelayMs, sleepImpl, log, verbose });
  const memory = health.health?.memory ?? null;
  const ok = health.healthy && memory?.compatible === true && memory?.migration_required === false;
  await stopFormalAiSidecar({ env, fsImpl, run, timeoutMs, log: null, verbose, reason: 'verification complete' });
  return { ok, health: health.health, error: ok ? null : health.error || `memory not ready after update (state=${memory?.migration_state ?? 'unknown'}, required=${memory?.migration_required ?? 'unknown'})` };
};

/**
 * Remove the build an update superseded, plus dangling Formal AI builds.
 *
 * Best-effort: a failure is logged and leaves the image for the idle unload.
 */
const removeSupersededFormalAiImages = async ({ env, run, timeoutMs, keepDigest, previousDigest, log, verbose }) => {
  try {
    const result = await removeFormalAiImages({ env, run, timeoutMs, log, verbose, select: candidate => candidate.id !== keepDigest && (candidate.id === previousDigest || candidate.repoTags.length === 0) });
    if (log && result.removed.length > 0) await log(`🧹 Removed ${result.removed.length} superseded Formal AI image(s), freeing ${describeBytesFreed(result.bytesFreed, result.bytesFreedSource)}`);
    if (log && result.failed.length > 0) await log(`⚠️ Could not remove superseded Formal AI image(s): ${result.failed.map(image => `${image.id}: ${image.error}`).join('; ')}`);
    return { removed: result.removed.map(image => image.id), failed: result.failed.map(image => image.id), bytesFreed: result.bytesFreed, bytesFreedSource: result.bytesFreedSource };
  } catch (error) {
    if (log) await log(`⚠️ Could not clean up superseded Formal AI images: ${error?.message || String(error)}`);
    return { removed: [], failed: [], bytesFreed: 0, error: error?.message || String(error) };
  }
};

/**
 * Update the Formal AI sidecar image, but only while no Formal AI task holds a
 * lease.
 *
 * @returns {Promise<{status: 'disabled'|'busy'|'unused'|'not-present'|'throttled'|'up-to-date'|'updated'|'rolled-back'|'failed', ...}>}
 */
export const updateFormalAiSidecarWhenIdle = async ({ env = process.env, fsImpl = fs, run = execFileAsync, timeoutMs, pullTimeoutMs = DEFAULT_PULL_TIMEOUT_MS, log = null, verbose = false, sleepImpl, healthAttempts, healthDelayMs, now = () => new Date(), lockOptions = {} } = {}) => {
  if (!isFormalAiAutoUpdateEnabled(env)) {
    if (verbose && log) await log('[VERBOSE] formal-ai-updater: auto-update disabled (operator pin or HIVE_MIND_FORMAL_AI_AUTO_UPDATE=0)');
    return { status: 'disabled', reason: String(env.HIVE_MIND_FORMAL_AI_IMAGE || '').trim() ? 'HIVE_MIND_FORMAL_AI_IMAGE pins a specific build' : 'HIVE_MIND_FORMAL_AI_AUTO_UPDATE is off' };
  }

  return withFormalAiSidecarLock(
    async () => {
      const { leaseCount } = await reconcileFormalAiSidecar({ env, fsImpl, run, timeoutMs, log, verbose });
      if (leaseCount > 0) {
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: ${leaseCount} Formal AI task(s) running; deferring the update`);
        return { status: 'busy', leaseCount };
      }

      const image = resolveFormalAiUpdateImage(env);
      const prefetch = isFormalAiPrefetchEnabled(env);
      const checkState = await readFormalAiSidecarState({ env, fsImpl });

      // Issue #2305: a host that does not use Formal AI must not download or
      // boot it. The first `--model formal-ai` task pulls the image on demand.
      const usage = describeFormalAiUsage({ state: checkState, env, now });
      if (!prefetch && !usage.recent) {
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: ${usage.used ? `Formal AI last used ${formatFormalAiDuration(usage.idleMs)} ago (unload window ${formatFormalAiDuration(usage.unloadAfterMs)})` : 'Formal AI has never been used on this host'}; not checking for updates`);
        return { status: 'unused', lastUsedAt: usage.used ? new Date(usage.lastUsedMs).toISOString() : null };
      }

      const intervalMs = resolveFormalAiUpdateCheckIntervalMs(env);
      const lastCheckMs = Date.parse(checkState.lastUpdateCheckAt ?? '');
      if (intervalMs > 0 && Number.isFinite(lastCheckMs) && now().getTime() - lastCheckMs < intervalMs) {
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: last checked ${formatFormalAiDuration(now().getTime() - lastCheckMs)} ago; next check in ${formatFormalAiDuration(intervalMs - (now().getTime() - lastCheckMs))}`);
        return { status: 'throttled', lastCheckAt: checkState.lastUpdateCheckAt, intervalMs };
      }

      const accepted = readAcceptedFormalAiImage(checkState);
      const acceptedMs = Date.parse(accepted?.updatedAt ?? '');
      if (!prefetch && Number.isFinite(acceptedMs) && usage.lastUsedMs !== null && usage.lastUsedMs <= acceptedMs) {
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: no Formal AI task has run since the update accepted ${formatFormalAiDuration(now().getTime() - acceptedMs)} ago; not checking for updates`);
        return { status: 'unused', lastUsedAt: new Date(usage.lastUsedMs).toISOString() };
      }

      const previousDigest = await readDockerImageDigest(image, { run, timeoutMs });
      const acceptedDigest = accepted?.digest ? await readDockerImageDigest(accepted.digest, { run, timeoutMs }) : null;
      // The Hive Mind image bakes Formal AI but is not what the updater
      // replaces, so serving from it does not make this a host to pull for.
      const fallbackImage = resolveFormalAiFallbackImage(env);
      const fallbackDigest = fallbackImage ? await readDockerImageDigest(fallbackImage, { run, timeoutMs }) : null;
      const servingDigest = checkState.imageDigest ? await readDockerImageDigest(checkState.imageDigest, { run, timeoutMs }) : null;
      const servedByFallback = Boolean(servingDigest && servingDigest === fallbackDigest);
      if (!prefetch && !previousDigest && !acceptedDigest && (!servingDigest || servedByFallback)) {
        if (verbose && log) await log(servedByFallback ? `[VERBOSE] formal-ai-updater: Formal AI is served by the Hive Mind image ${fallbackImage}; not downloading ${image}` : `[VERBOSE] formal-ai-updater: no Formal AI image on this host; the next Formal AI task will pull one`);
        return { status: 'not-present', image, ...(servedByFallback ? { servedBy: fallbackImage } : {}) };
      }

      // Every outcome below counts as a check, so neither a failing registry
      // nor a refused migration is retried more often than the interval.
      await writeFormalAiSidecarState({ ...checkState, lastUpdateCheckAt: now().toISOString() }, { env, fsImpl });

      const runningDigest = checkState.imageDigest || acceptedDigest || previousDigest;
      const remote = await resolveRemoteImageDigests(image, { run, timeoutMs, log, verbose });
      if (remote && runningDigest) {
        const localDigests = await readLocalImageRepoDigests(runningDigest, { run, timeoutMs });
        if (remote.digests.some(digest => localDigests.includes(digest))) {
          if (verbose && log) await log(`[VERBOSE] formal-ai-updater: ${image} is still ${remote.digests[0]} in the registry (${remote.via}); nothing to pull`);
          return { status: 'up-to-date', image, digest: runningDigest };
        }
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: registry has ${remote.digests.join(', ')} for ${image}; local image is known as ${localDigests.join(', ') || 'no registry digest'}`);
      }

      if (log) await log(`⬇️ Checking for a newer Formal AI image (${image})`);
      try {
        await pullDockerImage(['pull', '--quiet', image], { run, timeoutMs: pullTimeoutMs });
      } catch (error) {
        const message = dockerErrorMessage(error);
        // Issue #2154: this warning fired every ~5 minutes for hours ("Could not
        // pull … unauthorized") without ever saying that the registry was
        // refusing us, and the operator only learned of it when a Formal AI task
        // failed to start. A permanent refusal (unauthorized/denied/not-found)
        // is a configuration fault, not a transient blip: name it, say how to
        // fix it, and report the classification to the caller.
        // Issue #3207: a pull killed by its timeout has an empty stderr, so the
        // message alone used to classify it as "unknown".
        const classification = classifyDockerRegistryError(message, { error, timeoutMs: pullTimeoutMs });
        const permanent = ['unauthorized', 'denied', 'not-found'].includes(classification.kind);
        if (log) {
          const remediation = classification.remediation.length ? ` Fix it by one of: ${classification.remediation.join('; ')}.` : '';
          await log(`${permanent ? '🚨' : '⚠️'} Could not pull ${image} — ${classification.reason} (${classification.kind}); keeping the current Formal AI image: ${message}${permanent ? remediation : ''}`);
          if (classification.kind === 'timeout' && !error?.continuesInBackground) await log(describeInterruptedPullLeftovers(image));
        }
        return { status: 'failed', stage: 'pull', image, error: message, classification: classification.kind, permanent, remediation: classification.remediation };
      }

      const pulledDigest = await readDockerImageDigest(image, { run, timeoutMs });
      if (!pulledDigest) return { status: 'failed', stage: 'pull', image, error: 'Missing image digest after pull' };
      if (pulledDigest === runningDigest) {
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: ${image} already at ${pulledDigest}`);
        return { status: 'up-to-date', image, digest: pulledDigest };
      }

      // Memory must not be touched while a container has it open.
      await stopFormalAiSidecar({ env, fsImpl, run, timeoutMs, log, verbose, reason: 'updating the Formal AI image' });
      await ensureFormalAiMemoryVolume({ image: pulledDigest, run, timeoutMs, log, verbose });

      let preflight;
      try {
        preflight = await runFormalAiMemoryCommand(pulledDigest, ['upgrade-status', '--path', FORMAL_AI_MEMORY_PATH, '--format', 'json'], { run, timeoutMs });
      } catch (error) {
        const message = dockerErrorMessage(error);
        if (log) await log(`🚨 Formal AI ${image} refused the persisted memory during preflight; keeping ${runningDigest ?? 'the current image'}: ${message}`);
        return { status: 'failed', stage: 'preflight', image, digest: pulledDigest, preflight: error?.payload ?? null, error: message };
      }

      if (preflight.compatible !== true || typeof preflight.migration_required !== 'boolean' || (preflight.migration_required && (preflight.path_exists !== true || !Number.isSafeInteger(preflight.detected_schema_version) || !/^[a-f0-9]{64}$/u.test(preflight.source_sha256)))) {
        if (log) await log(`🚨 Formal AI ${image} could not confirm compatibility with persisted memory (${preflight.refusal_code ?? 'unknown'}: ${preflight.refusal_reason ?? 'no reason given'}); update abandoned`);
        return { status: 'failed', stage: 'preflight', image, digest: pulledDigest, preflight, error: preflight.refusal_reason || 'incompatible or incomplete memory preflight' };
      }

      let receipt = null;
      if (preflight.migration_required && preflight.path_exists) {
        const backupPath = `${FORMAL_AI_MEMORY_MOUNT}/memory.lino.schema-${preflight.detected_schema_version ?? 'unknown'}.bak`;
        const receiptPath = `${FORMAL_AI_MEMORY_MOUNT}/memory-upgrade-receipt.json`;
        if (log) await log(`🧬 Migrating Formal AI memory from schema ${preflight.detected_schema_version} to ${preflight.target_schema_version} (${preflight.migration_id ?? 'unnamed migration'})`);
        try {
          receipt = await runFormalAiMemoryCommand(pulledDigest, ['migrate', '--path', FORMAL_AI_MEMORY_PATH, '--backup', backupPath, '--receipt', receiptPath, '--format', 'json'], { run, timeoutMs });
        } catch (error) {
          const message = dockerErrorMessage(error);
          // The contract is refuse-or-succeed: a failed migrate leaves the file alone.
          if (log) await log(`🚨 Formal AI memory migration was not confirmed. Inspect the volume before retrying: ${message}`);
          return { status: 'failed', stage: 'migrate', image, digest: pulledDigest, preflight, refusal: error?.payload ?? null, error: message };
        }

        // Bind the migration to the observed source and verify the recovery copy before acceptance.
        if (receipt.original_sha256 !== preflight.source_sha256 || receipt.memory_path !== FORMAL_AI_MEMORY_PATH || receipt.backup_path !== backupPath || receipt.from_schema_version !== preflight.detected_schema_version || receipt.to_schema_version !== preflight.target_schema_version || receipt.migration_id !== preflight.migration_id || receipt.rollback_supported !== true || receipt.rollback_strategy !== 'restore_backup_path' || (await readMemoryFileSha256(pulledDigest, backupPath, { run, timeoutMs })) !== receipt.original_sha256) {
          const error = 'Migration receipt does not match preflight. Preserve the volume and backup for investigation.';
          if (log) await log(`🚨 ${error}`);
          return { status: 'failed', stage: 'migration-receipt', image, digest: pulledDigest, preflight, receipt, error };
        }
        if (verbose && log) await log(`[VERBOSE] formal-ai-updater: migration ${receipt.migration_id} ${receipt.from_schema_version}→${receipt.to_schema_version}, ${receipt.event_count} event(s), backup ${receipt.backup_path}, rollback=${receipt.rollback_supported}`);
      } else if (verbose && log) {
        await log(`[VERBOSE] formal-ai-updater: no memory migration required (schema ${preflight.detected_schema_version ?? 'none'}, state ${preflight.migration_state})`);
      }

      const verification = await verifyImageServesMemory({ image: pulledDigest, env, fsImpl, run, timeoutMs, log, verbose, sleepImpl, healthAttempts, healthDelayMs });
      if (!verification.ok) {
        if (log) await log(`🚨 Formal AI ${image} could not serve the persisted memory after the update: ${verification.error}`);
        const rollback = receipt ? await rollbackFormalAiMemory({ image: pulledDigest, receipt, run, timeoutMs, log }) : { restored: false, verified: true, error: null };
        return { status: rollback.verified ? 'rolled-back' : 'failed', stage: 'verify', image, digest: pulledDigest, preflight, receipt, rollback, error: verification.error };
      }

      const updatedAt = now().toISOString();
      // The registry digest pins exactly this build, so it can be pulled back
      // after an idle unload even once `:latest` has moved on (issue #2305).
      const repoDigest = await readFormalAiRepoDigest(pulledDigest, { run, timeoutMs });
      await writeFormalAiSidecarState({ ...(await readFormalAiSidecarState({ env, fsImpl })), image, imageDigest: pulledDigest, lastUpdate: { image, digest: pulledDigest, repoDigest, previousDigest: runningDigest, version: verification.health?.version ?? null, migrationId: receipt?.migration_id ?? null, memorySchemaVersion: verification.health?.memory?.schema_version ?? null, updatedAt } }, { env, fsImpl });

      if (log) await log(`✅ Formal AI updated to ${verification.health?.version ?? pulledDigest}${receipt ? ` (memory migrated ${receipt.from_schema_version}→${receipt.to_schema_version}, backup ${receipt.backup_path})` : ''}; the sidecar stays stopped until a Formal AI task needs it`);

      // The new build is verified, so the one it replaced — and any older
      // dangling build — is dead weight (issue #2305 requirement 3).
      const cleanup = await removeSupersededFormalAiImages({ env, run, timeoutMs, keepDigest: pulledDigest, previousDigest: runningDigest, log, verbose });
      return { status: 'updated', image, digest: pulledDigest, previousDigest: runningDigest, preflight, receipt, health: verification.health, updatedAt, cleanup };
    },
    { env, fsImpl, sleepImpl, log, ...lockOptions }
  );
};

export default {
  FORMAL_AI_UPDATE_TAG,
  describeMemoryRefusal,
  isFormalAiAutoUpdateEnabled,
  parseJsonBlock,
  tryParseJsonBlock,
  readMemoryFileSha256,
  resolveFormalAiUpdateImage,
  rollbackFormalAiMemory,
  runFormalAiMemoryCommand,
  updateFormalAiSidecarWhenIdle,
};
