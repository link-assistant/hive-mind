import { dockerContainerAbsent, dockerObjectAbsent } from './receipt.mjs';
import { randomUUID } from 'node:crypto';
import { retryNetwork } from '../network/retry.mjs';
/**
 * Mechanics shared by every on-demand Docker sidecar Hive Mind runs.
 *
 * The Formal AI sidecar (issue #2146) and the router sidecar (issue #2164) are
 * different services with different reasons to exist, but their *mechanics* are
 * the same problem solved twice: one container shared by concurrent tasks, a
 * lease per task, a durable JSON record that is only ever a cache of what
 * Docker actually reports, and an exclusive lock so a launch and an update can
 * never interleave.
 *
 * Those mechanics live here so the two lifecycles stay in step — a fix to lease
 * reconciliation or to the network guard applies to both — and so each sidecar
 * module is left holding only the part that is genuinely its own: which image,
 * which mounts, which readiness check, and what the task is handed.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 * @see https://github.com/link-assistant/hive-mind/issues/2164
 */

import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { sanitizeCredentialText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { resolveBotStateDir } from '../sessions/store.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_DOCKER_TIMEOUT_MS = 120_000;
// Pulling a sidecar image is the one Docker call that legitimately takes many
// minutes, so it gets its own budget instead of the general command timeout.
export const DEFAULT_IMAGE_TIMEOUT_MS = 600_000;

export const sleep = interruptibleDelay;

/** Run `docker …` and return trimmed stdout. Throws on a non-zero exit. */
export const dockerText = async (run, args, { timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) => {
  const execute = timeout => run('docker', args, { encoding: 'utf8', timeout });
  const result = args[0] === 'pull' ? await retryNetwork(execute, { timeoutMs }) : await execute(timeoutMs);
  if (result?.killed || result?.signal || (result?.code !== undefined && result.code !== 0)) throw Object.assign(new Error('Docker command failed'), { code: result.code, signal: result.signal, killed: result.killed, stdout: result.stdout, stderr: result.stderr });
  return String(result?.stdout ?? '').trim();
};

/** Run `docker …` for its effect only, reporting success as a boolean. */
export const dockerOk = async (run, args, options) => {
  try {
    await dockerText(run, args, options);
    return true;
  } catch {
    return false;
  }
};

/**
 * Mask the secrets a `docker` argv carries.
 *
 * `execFile` builds a failed command's message as "Command failed: <argv…>",
 * and the argvs assembled here carry real secrets: the router's
 * `--env TOKEN_SECRET=…`, a leased `--env ROUTER_CATALOGUE_TOKEN=…`, a
 * provider's `--api-key …`. stderr is preferred over that message precisely
 * because it describes the failure without the command line, but stderr is
 * empty when the process is killed on a timeout — so whatever survives is
 * masked before anyone reads it.
 *
 * Every `--env` value is dropped (docker argv policy: any of them may be a
 * secret the shape rules cannot recognize); everything else, stderr included,
 * goes through the shared @link-foundation/sensitive-data-sanitizer engine
 * (#3739/#3740) like any other text meant for a human.
 */
const maskDockerArgvSecrets = text => sanitizeCredentialText(String(text ?? '').replace(/(--env[= ])([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g, '$1$2=***'));

/** The message a failed `docker` invocation should be reported with. */
export const dockerErrorMessage = error => maskDockerArgvSecrets(error?.stderr?.toString?.().trim() || error?.message || String(error));

/**
 * Inspect a container without treating "absent" as an error.
 *
 * `status` is Docker's `.State.Status` (`created`, `running`, `restarting`,
 * `paused`, `exited`, `dead`, …), or null when the answer did not carry it.
 *
 * @returns {Promise<{exists: boolean, running: boolean, status: string|null, image: string|null, imageDigest: string|null}>}
 */
export const inspectDockerContainer = async (name, { run = execFileAsync, timeoutMs } = {}) => {
  try {
    const raw = await dockerText(run, ['inspect', name, '--type=container', '--format', '{{.State.Running}}|{{.Config.Image}}|{{.Image}}|{{.State.Status}}'], { timeoutMs });
    const [running, image, imageDigest, status, extra] = raw.split('|');
    if (!['true', 'false'].includes(running) || !image || !imageDigest || extra !== undefined || (status !== undefined && !LIVE_CONTAINER_STATUSES.has(status) && !['exited', 'dead', 'removing'].includes(status))) throw new Error('Invalid Docker inspect response');
    return { exists: true, running: running === 'true', status: status || null, image: image || null, imageDigest: imageDigest || null };
  } catch (error) {
    if (!dockerContainerAbsent(name, error)) throw Object.assign(new Error('Docker inspect could not verify container state'), { code: error?.code });
    return { exists: false, running: false, status: null, image: null, imageDigest: null };
  }
};

/** Resolve the local content digest of an image reference, or null when it is absent. */
export const readDockerImageDigest = async (image, { run = execFileAsync, timeoutMs } = {}) => {
  try {
    const digest = await dockerText(run, ['image', 'inspect', image, '--format', '{{.Id}}'], { timeoutMs });
    if (!/^sha256:[a-zA-Z0-9._-]+$/.test(digest)) throw new Error('Docker did not confirm the local image ID');
    return digest;
  } catch (error) {
    if (dockerObjectAbsent('image', image, error)) return null;
    throw error;
  }
};

/** A container's IPv4 address on one named network, or null when it has none. */
export const readDockerContainerAddress = async (containerName, network, { run = execFileAsync, timeoutMs } = {}) => {
  try {
    return (await dockerText(run, ['inspect', containerName, '--type=container', '--format', `{{with index .NetworkSettings.Networks "${network}"}}{{.IPAddress}}{{end}}`], { timeoutMs })) || null;
  } catch {
    return null;
  }
};

/**
 * Create the private network a sidecar and its tasks share.
 *
 * `--internal` is the security requirement: the sidecar endpoint must not be
 * published to the host and must not be reachable from any other network. An
 * existing network that is *not* internal is a stale artifact from an older
 * deployment and is replaced — but only while nothing is attached to it, since
 * removing a network out from under a running container would break it.
 */
export const ensureInternalDockerNetwork = async ({ name, label, run = execFileAsync, timeoutMs, log = null, verbose = false, logPrefix = 'docker-sidecar' } = {}) => {
  const inspect = async () => {
    const raw = await dockerText(run, ['network', 'inspect', name, '--format', '{{.Internal}}|{{len .Containers}}'], { timeoutMs });
    const match = /^(true|false)\|(\d+)$/.exec(raw);
    if (!match) throw new Error('Docker did not confirm network isolation');
    return { internal: match[1] === 'true', containers: Number(match[2]) };
  };
  let network;
  try {
    network = await inspect();
  } catch (error) {
    if (!dockerObjectAbsent('network', name, error)) throw error;
  }
  if (network?.internal) return { created: false, internal: true };
  if (network) {
    if (network.containers > 0) throw new Error(`Network '${name}' is not internal and has ${network.containers} attached container(s). Detach them before retrying.`);
    if (verbose && log) await log(`[VERBOSE] ${logPrefix}: replacing non-internal network '${name}'`);
    await dockerText(run, ['network', 'rm', name], { timeoutMs });
  }
  await dockerText(run, ['network', 'create', '--internal', '--label', `${label}=network`, name], { timeoutMs });
  if (!(await inspect()).internal) throw new Error('Created network is not internal');
  if (verbose && log) await log(`[VERBOSE] ${logPrefix}: created internal network '${name}'`);
  return { created: true, internal: true };
};

/**
 * Add a network to an already-created container.
 *
 * A single `docker run --network` *replaces* the container's default bridge, so
 * an `--internal` network passed that way would also cut the container off from
 * GitHub and the package registries. Attaching afterwards is additive, which is
 * what both sidecars need — for the task container, and for the router sidecar
 * itself, which must keep its outbound route to the vendor APIs.
 */
export const attachDockerNetwork = async ({ network, container, alias = null, run = execFileAsync, timeoutMs, log = null, verbose = false, logPrefix = 'docker-sidecar' } = {}) => {
  if (!container) return { attached: false, error: 'no container' };
  const args = ['network', 'connect'];
  if (alias) args.push('--alias', alias);
  args.push(network, container);
  try {
    await dockerText(run, args, { timeoutMs });
    if (verbose && log) await log(`[VERBOSE] ${logPrefix}: attached '${container}' to '${network}'${alias ? ` as '${alias}'` : ''}`);
    return { attached: true, error: null };
  } catch (error) {
    const message = dockerErrorMessage(error);
    // Docker reports an already-attached container as an error; that is success.
    if (message.replace(/^Error response from daemon: /, '') === `endpoint with name ${container} already exists in network ${network}`) return { attached: true, error: null };
    if (log) await log(`⚠️ Could not attach '${container}' to network '${network}': ${message}`);
    return { attached: false, error: message };
  }
};

/** Create a named volume if it is missing. Never removed by any caller: it holds the data the sidecar exists to keep. */
export const ensureDockerVolume = async ({ name, label, role = 'data', run = execFileAsync, timeoutMs, log = null, verbose = false, logPrefix = 'docker-sidecar' } = {}) => {
  try {
    const existing = await dockerText(run, ['volume', 'inspect', '--format', '{{.Name}}', name], { timeoutMs });
    if (existing !== name) throw new Error('Docker did not confirm the sidecar volume');
    return { created: false };
  } catch (error) {
    if (!dockerObjectAbsent('volume', name, error)) throw error;
  }
  const created = await dockerText(run, ['volume', 'create', '--label', `${label}=${role}`, name], { timeoutMs });
  if (created !== name) throw new Error('Sidecar volume creation unconfirmed');
  if (verbose && log) await log(`[VERBOSE] ${logPrefix}: created volume '${name}'`);
  return { created: true };
};

/** Path of a sidecar's durable record inside the bot state directory. */
export const resolveSidecarStatePath = (fileName, env = process.env) => path.join(resolveBotStateDir(env), fileName);

/**
 * Read a durable sidecar record. Only absence permits initialization. A failed read must never authorize dropping leases.
 * Async because the bot reads it while it serves Telegram updates (issue #3278).
 */
export const readSidecarState = async ({ fileName, emptyState, env = process.env, fsImpl = fs } = {}) => {
  let raw;
  try {
    raw = await fsImpl.promises.readFile(resolveSidecarStatePath(fileName, env), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...emptyState, leases: [] };
    throw Object.assign(new Error('Sidecar lease state unavailable'), { code: error?.code });
  }
  // JSON parser errors may include a fragment of the signing secret.
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid sidecar lease state');
  }
  const leases = parsed?.leases;
  if (!Array.isArray(leases) || (parsed.version !== undefined && parsed.version !== emptyState.version) || leases.some(lease => typeof lease?.sessionId !== 'string' || !lease.sessionId.trim()) || new Set(leases.map(lease => lease.sessionId)).size !== leases.length) throw new Error('Invalid sidecar lease inventory');
  return { ...emptyState, ...parsed };
};

/**
 * Persist a sidecar record atomically so a crash mid-write cannot corrupt it.
 *
 * `mode` exists because the router's record holds its JWT signing secret, which
 * mints subscription access: that file must not be world-readable (issue #2164).
 */
export const writeSidecarState = async (state, { fileName, env = process.env, fsImpl = fs, mode = 0o600 } = {}) => {
  // Metadata-only updates must not displace live leases.
  if (!Object.hasOwn(state, 'leases')) state = { ...(await readSidecarState({ fileName, env, fsImpl, emptyState: { version: 1, leases: [] } })), ...state };
  const target = resolveSidecarStatePath(fileName, env);
  await fsImpl.promises.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fsImpl.promises.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode, flag: 'wx' });
    await fsImpl.promises.rename(temporary, target);
  } catch (error) {
    if (error?.code !== 'EEXIST') await fsImpl.promises.rm(temporary, { force: true }).catch(() => console.warn('[docker-sidecar] Could not remove temporary lease state'));
    throw error;
  }
  return state;
};

/**
 * How long a lease whose task container does not exist yet is kept.
 *
 * A lease is taken *before* start-command creates the task container, because
 * the endpoint and the token have to be known when the task's environment is
 * built. During that window the container legitimately does not exist yet — and
 * creating it can take a long time when the isolation image still has to be
 * pulled. The grace covers only that window: once Docker reports the container
 * at all, its own state decides (issue #3210). Within the window the launch
 * state decides too: a lease whose launcher has exited ends at once, so the
 * fixed hour only bounds a launcher that hangs or runs on another host.
 */
export const LEASE_START_GRACE_MS = 60 * 60 * 1000;

/**
 * Who is launching the task a lease was taken for: the process that holds the
 * lease until start-command has created the container, and releases it when
 * the launch fails.
 */
export const describeLeaseLauncher = ({ pid = process.pid, host = os.hostname() } = {}) => ({ pid, host });

const isProcessAlive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH establishes that the launcher disappeared.
    return error?.code !== 'ESRCH';
  }
};

/**
 * Whether the launch a lease is waiting for can no longer happen: the process
 * that took the lease on this host has exited without creating the container
 * (issue #3210). A lease from another host (or an older lease without a
 * launcher) cannot be judged this way and keeps the plain launch grace.
 */
export const isLeaseLaunchAbandoned = (lease, { host = os.hostname(), processAlive = isProcessAlive } = {}) => {
  const launcher = lease?.launcher;
  if (!launcher || !Number.isInteger(launcher.pid) || launcher.pid <= 0 || launcher.host !== host) return false;
  return !processAlive(launcher.pid);
};

// Container states in which the task is still starting or still alive. Anything
// else Docker reports (`exited`, `dead`, `removing`) means the task is over.
const LIVE_CONTAINER_STATUSES = new Set(['created', 'running', 'restarting', 'paused']);

const isContainerAlive = container => container.running || LIVE_CONTAINER_STATUSES.has(container.status);

const describeDroppedLease = (lease, container, launchAbandoned = false) => {
  if (container.exists) return `task container stopped${container.status ? ` (${container.status})` : ''}`;
  if (!lease.containerSeen && launchAbandoned) return `the process launching it (pid ${lease.launcher.pid}) exited before creating the task container`;
  return lease.containerSeen ? 'task container no longer exists' : 'task container never appeared within the launch grace';
};

/**
 * Drop leases whose task container is gone or stopped, so a crashed or finished
 * run cannot pin a sidecar up.
 *
 * Liveness is re-derived from Docker on every call rather than trusted from the
 * store, which is what lets a restarted bot converge instead of orphaning.
 *
 * - The container exists and is alive: the lease is kept and marked as seen.
 * - The container exists but has stopped: the lease ends at once, whether or
 *   not it was ever seen running — a short task can finish between two ticks.
 * - The container does not exist: the lease is kept only while it was never
 *   seen, the process launching it is still alive and the launch grace has not
 *   elapsed. The launch grace is only a backstop for a launcher that hangs or
 *   runs on another host; a launcher that exited ends the lease at once.
 *
 * @param {Array<object>} leases
 * @param {{onDropped?: (lease: object) => Promise<void>|void}} options
 *   `onDropped` lets a sidecar clean up what the lease owned — the router
 *   revokes the task's token there.
 */
export const reconcileSidecarLeases = async (leases, { run = execFileAsync, timeoutMs, log = null, verbose = false, now = () => Date.now(), onDropped = null, logPrefix = 'docker-sidecar', host, processAlive } = {}) => {
  const live = [];
  for (const lease of leases) {
    if (!lease?.sessionId) continue;
    const container = await inspectDockerContainer(lease.sessionId, { run, timeoutMs });
    if (container.exists && isContainerAlive(container)) {
      live.push(lease.containerSeen ? lease : { ...lease, containerSeen: true });
      continue;
    }
    const launchAbandoned = !container.exists && !lease.containerSeen && isLeaseLaunchAbandoned(lease, { host, processAlive });
    if (!container.exists && !lease.containerSeen && !launchAbandoned) {
      const age = now() - (Date.parse(lease.acquiredAt ?? '') || 0);
      if (age < LEASE_START_GRACE_MS) {
        if (verbose && log) await log(`[VERBOSE] ${logPrefix}: keeping lease '${lease.sessionId}' whose task container does not exist yet (${Math.round(age / 1000)}s into the ${Math.round(LEASE_START_GRACE_MS / 1000)}s launch grace)`);
        live.push(lease);
        continue;
      }
    }
    if (verbose && log) await log(`[VERBOSE] ${logPrefix}: dropping lease '${lease.sessionId}': ${describeDroppedLease(lease, container, launchAbandoned)}`);
    if (onDropped) await onDropped(lease);
  }
  return live;
};

/**
 * Periodic best-effort maintenance timer shared by the sidecar lifecycles.
 *
 * Both the Formal AI and the router sidecar need the same thing: a tick that
 * runs immediately, repeats on an interval, never keeps the process alive on
 * shutdown, and never rejects into the bot's event loop. Keeping one
 * implementation means a fix to that shape applies to both.
 *
 * @returns {{stop: () => void}}
 */
export const startSidecarMaintenance = ({ runTick, logPrefix = 'sidecar-maintenance', env = process.env, log = null, verbose = false, intervalMs, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) => {
  let pending = false;
  let stopped = false;
  const tick = async () => {
    if (pending || stopped) return;
    pending = true;
    try {
      await runTick({ env, log, verbose });
    } catch (error) {
      console.error(`[${logPrefix}] tick failed: ${dockerErrorMessage(error)}`);
    } finally {
      pending = false;
    }
  };

  const timer = setIntervalImpl(tick, intervalMs);
  timer?.unref?.();
  tick();
  return {
    stop: () => {
      stopped = true;
      clearIntervalImpl(timer);
    },
  };
};

export default {
  attachDockerNetwork,
  dockerErrorMessage,
  dockerOk,
  dockerText,
  ensureDockerVolume,
  describeLeaseLauncher,
  ensureInternalDockerNetwork,
  inspectDockerContainer,
  isLeaseLaunchAbandoned,
  readDockerContainerAddress,
  readDockerImageDigest,
  readSidecarState,
  reconcileSidecarLeases,
  resolveSidecarStatePath,
  sleep,
  startSidecarMaintenance,
  writeSidecarState,
};
