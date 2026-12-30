/**
 * Lifecycle of the `hive-mind-router` sidecar (issue #2164, EXPERIMENTAL).
 *
 * `lib/router/isolation.mjs` decides what a routed task should see. This module
 * makes that true: it starts one Link.Assistant Router container, mounts the
 * operator's vendor credentials into it and nowhere else, mints one scoped
 * `la_sk_…` token per task, and stops the container once the last task that
 * needed it has finished.
 *
 * Two properties drive the design and are worth stating outright:
 *
 * 1. **The sidecar listens on the internal network only.** Unlike the Formal
 *    AI sidecar, which only ever talks to tasks, this container must also reach
 *    api.anthropic.com and api.github.com, so it sits on two networks: it is
 *    created on the `--internal` one (that is where its alias resolves) and the
 *    default bridge is connected afterwards for the upstream route. Because the
 *    router only accepts a single `--host`, the entrypoint resolves the alias to
 *    the internal address and binds to *that* — nothing on the bridge, and so
 *    nothing on the host or in an unrelated container, can open the port
 *    (issue #2190). Before that change the router bound `0.0.0.0` and any
 *    container on the default bridge could reach it.
 * 2. **`TOKEN_SECRET` never leaves this process.** It signs every token, so
 *    anyone holding it can mint subscription access — upstream states it plainly:
 *    "Keep it out of the environment of the tasks themselves." It is generated
 *    once, persisted in a mode-0600 state file, and passed only to the router.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2164
 * @see https://github.com/link-assistant/router
 */

import { removeSidecar, removeSidecarNetwork } from '../docker/sidecar-removal.mjs';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { attachDockerNetwork, DEFAULT_IMAGE_TIMEOUT_MS, describeLeaseLauncher, dockerErrorMessage, dockerOk, dockerText, ensureDockerVolume, ensureInternalDockerNetwork, inspectDockerContainer, readDockerImageDigest, readSidecarState, reconcileSidecarLeases, resolveSidecarStatePath, sleep, writeSidecarState } from '../docker/sidecar.mjs';
import { drainTaskSessionData } from './session-drain.mjs';
import { validRouterToken, buildRouterTaskWiringScript, getInternalRouterBaseUrl, resolveRouterBaseUrl, resolveRouterDialect, resolveRouterSidecarImage, ROUTER_CREDENTIAL_MOUNTS, ROUTER_DATA_MOUNT, ROUTER_DATA_VOLUME_NAME, ROUTER_GH_CONFIG_MOUNT, ROUTER_SIDECAR_CONTAINER_NAME, ROUTER_SIDECAR_LABEL, ROUTER_SIDECAR_NETWORK_ALIAS, ROUTER_SIDECAR_NETWORK_NAME, ROUTER_SIDECAR_PORT, ROUTER_TLS_DNS_NAMES } from './isolation.mjs';
import { withStateLock } from '../runtime/state-lock.mjs';
import { routerSidecarExtraArgs, verifyRouterSidecarStorage } from './storage-contract.mjs';
import { ensureCodexHistory } from '../../codex-state/storage-lock.mjs';
import { codexStatePaths, prepareCodexOperatorAuth } from '../../codex-state/shared.mjs';
import { CODEX_SESSION_DIRECTORIES } from '../agents/codex/sessions.mjs';
import { dockerCodexExecutionHome } from '../agents/codex/task-scope.mjs';
import { prepareStorageDirectory } from '../runtime/storage-directory.mjs';
import { DockerMountBackingError, resolveDockerIsolationMountSources } from '../docker/mount-namespace.mjs';
import { getDockerIsolationImage } from '../cli/hive/mind-image.mjs';

/** Whether a host path exists, without blocking the bot's event loop on a stat (issue #3278). */
const pathExists = target =>
  fs.promises.access(target).then(
    () => true,
    () => false
  );
const execFileAsync = promisify(execFile);

const LOG_PREFIX = 'router-sidecar';
const STATE_FILE_NAME = 'router-sidecar.json';
const SIDECAR_LOCK_NAME = 'router-sidecar';
const DEFAULT_HEALTH_ATTEMPTS = 60;
/** HOME inside the isolation image; the wiring script writes under it. */
const TASK_CONTAINER_HOME = '/home/box';
const DEFAULT_HEALTH_DELAY_MS = 1000;
/** Where the sidecar's upstream route comes from unless HIVE_MIND_ROUTER_UPSTREAM_NETWORK says otherwise. */
export const ROUTER_SIDECAR_UPSTREAM_NETWORK = 'bridge';
/**
 * The sidecar's entrypoint (issue #2190).
 *
 * Resolves the container's own alias on the internal network — which is its
 * primary network, so the name is present at start — and serves on that
 * address alone. `getent` and `sh` were verified to be in the image
 * (docs/case-studies/issue-2190). Refusing to start when the name does not
 * resolve is deliberate: falling back to 0.0.0.0 would be the exposure this
 * script exists to prevent.
 */
export const ROUTER_SIDECAR_BIND_COMMAND = [`addr=$(getent hosts ${ROUTER_SIDECAR_NETWORK_ALIAS} | head -n 1 | cut -d ' ' -f 1)`, `[ -n "$addr" ] || { echo "hive-mind-router: '${ROUTER_SIDECAR_NETWORK_ALIAS}' does not resolve on the internal network; refusing to bind 0.0.0.0" >&2; exit 1; }`, `exec router serve --host "$addr" --port ${ROUTER_SIDECAR_PORT}`].join('; ');

// Diagnostics must not turn an issued token or a completed mutation into
// an apparent failure. Preserve the original warning if the sink rejects.
export async function routerDiagnostic(log, message) {
  try {
    await log?.(message);
  } catch {
    console.warn(message);
  }
}

/**
 * Default limits stamped onto every task token.
 *
 * A TTL is the crash backstop: if Hive Mind dies before it can revoke, the token
 * stops working on its own. The request cap is deliberately generous — it exists
 * to bound a runaway loop, not to interrupt legitimate work.
 */
export const ROUTER_TOKEN_TTL_HOURS = 24;
export const ROUTER_TOKEN_MAX_REQUESTS = 5000;

const EMPTY_STATE = Object.freeze({ version: 1, image: null, imageDigest: null, startedAt: null, leases: [], tokenSecret: null, lastUpdate: null });

/** Is Hive Mind allowed to manage the router container itself? */
export const isRouterSidecarEnabled = (env = process.env) => {
  const raw = String(env?.HIVE_MIND_ROUTER_SIDECAR || '')
    .trim()
    .toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no';
};

// Image resolution and the route dialect derived from it now live in
// lib/router/isolation.mjs, the leaf both this module and the task wiring
// import (issue #2202). Re-exported so callers keep their import site.
export { resolveRouterDialect, resolveRouterSidecarImage };

export const resolveRouterSidecarStatePath = (env = process.env) => resolveSidecarStatePath(STATE_FILE_NAME, env);

export const readRouterSidecarState = ({ env = process.env, fsImpl = fs } = {}) => readSidecarState({ fileName: STATE_FILE_NAME, emptyState: EMPTY_STATE, env, fsImpl });

/** Persisted with mode 0600: this record holds the token-signing secret. */
export const writeRouterSidecarState = (state, { env = process.env, fsImpl = fs } = {}) => writeSidecarState(state, { fileName: STATE_FILE_NAME, env, fsImpl, mode: 0o600 });

export const withRouterSidecarLock = (fn, options = {}) => withStateLock(SIDECAR_LOCK_NAME, fn, options);

/**
 * The signing secret, generated once and reused.
 *
 * It must survive a sidecar restart: tokens already handed to running tasks were
 * signed with it, and a fresh secret would invalidate every one of them mid-run.
 * `HIVE_MIND_ROUTER_TOKEN_SECRET` lets an operator supply their own.
 */
export const resolveRouterTokenSecret = ({ state, env = process.env, generate = () => crypto.randomBytes(32).toString('hex') } = {}) => {
  const fromEnv = String(env?.HIVE_MIND_ROUTER_TOKEN_SECRET || '').trim();
  if (fromEnv) return { secret: fromEnv, generated: false };
  if (state?.tokenSecret) return { secret: state.tokenSecret, generated: false };
  return { secret: generate(), generated: true };
};

/**
 * Credential directories to mount into the sidecar, with the env var the router
 * reads each from.
 *
 * `~/.config/gh` is included: the router presents the operator's GitHub token
 * upstream so a routed task never holds one (R12), and it finds that token the
 * same way gh does, through `GH_CONFIG_DIR`.
 */
export const getRouterCredentialMounts = async ({ homeDir = os.homedir(), existsSync: exists = pathExists } = {}) => {
  const mounts = [...ROUTER_CREDENTIAL_MOUNTS, ROUTER_GH_CONFIG_MOUNT].map(mount => ({ ...mount, source: path.join(homeDir, ...mount.home.split('/')) }));
  const present = await Promise.all(mounts.map(mount => exists(mount.source)));
  return mounts.filter((_, index) => present[index]);
};

// The sidecar is shared by every tool, and a running one is only verified, not
// rebuilt, while leases are held. The mounts therefore never depend on which
// tool starts it: otherwise a sidecar started for another tool on a host
// without ~/.codex would refuse every later Codex task (issue #4248).
export async function prepareRouterCodexMounts({ homeDir, env, exists = pathExists }) {
  const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
  const source = codexStatePaths(homeDir);
  const target = codexStatePaths(TASK_CONTAINER_HOME);
  const mounts = [{ source: source.sqlite, target: target.sqlite, envVar: 'CODEX_SQLITE_HOME' }, { source: source.audit, target: target.audit, readOnly: true }, ...CODEX_SESSION_DIRECTORIES.map(name => ({ source: path.join(codexHome, name), target: path.join(TASK_CONTAINER_HOME, '.codex', name), readOnly: true }))];
  for (const mount of mounts) await prepareStorageDirectory(mount.source);
  await ensureCodexHistory(source.sqlite, { verbose: env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' });
  mounts.push(...CODEX_SESSION_DIRECTORIES.map(name => ({ source: path.join(codexHome, name), target: path.join(dockerCodexExecutionHome(TASK_CONTAINER_HOME), name), readOnly: true })));
  if (env.HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH !== '0') {
    await prepareCodexOperatorAuth(codexHome, source.auth);
    mounts.push({ source: source.auth, target: target.auth, envVar: 'CODEX_HOME', credentialPresent: await exists(path.join(source.auth, 'auth.json')) });
  }
  return mounts;
}

/** `HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH=0` names a Codex API-key provider configured in Router's store. */
export const isRouterCodexApiKeyDeployment = ({ env = process.env, tool } = {}) => tool === 'codex' && env.HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH === '0';

/** Does the sidecar hold a vendor credential, as opposed to only a GitHub one? */
const hasVendorCredential = mounts => mounts.some(mount => mount.credentialPresent !== false && mount.envVar && ![ROUTER_GH_CONFIG_MOUNT.envVar, 'CODEX_SQLITE_HOME'].includes(mount.envVar));

/**
 * Build the `docker run` argv for the sidecar.
 *
 * The credential mounts are intentionally **not** `:ro`. Vendor OAuth
 * credentials are refresh tokens: the CLI rewrites them when they expire, and a
 * read-only mount would silently discard every rotation, leaving the operator
 * with credentials that stop working the moment the current access token lapses.
 */
export const buildRouterSidecarRunArgs = ({ image, tokenSecret, credentialMounts = [], user, containerName = ROUTER_SIDECAR_CONTAINER_NAME, env = process.env } = {}) => {
  const extraArgs = routerSidecarExtraArgs(env);
  const args = ['run', '--detach', '--name', containerName, '--label', `${ROUTER_SIDECAR_LABEL}=sidecar`, '--restart', 'no'];

  // Issue #2190: the internal network is the *primary* one, so the alias is
  // present from the first instant and the bind script below can resolve it.
  // The upstream bridge is connected after creation (see acquireRouterSidecar):
  // a container created on an `--internal` network has no default route until
  // then, which is exactly why the order matters.
  args.push('--network', ROUTER_SIDECAR_NETWORK_NAME, '--network-alias', ROUTER_SIDECAR_NETWORK_ALIAS);
  // The router accepts one `--host`; there is no "bind to this interface"
  // option (reported upstream, see docs/case-studies/issue-2190). The image
  // ships `sh` and `getent`, so the address is resolved at start instead.
  args.push('--entrypoint', 'sh');
  if (user) args.push('--user', user);

  args.push('--env', `ROUTER_PORT=${ROUTER_SIDECAR_PORT}`, '--env', `TOKEN_SECRET=${tokenSecret}`, '--env', `DATA_DIR=${ROUTER_DATA_MOUNT}`, '--env', `AUDIT_LOG=${ROUTER_DATA_MOUNT}/audit.jsonl`);

  // TLS is not optional here: `gh` refuses a plaintext host, so an HTTP router
  // could never mediate GitHub traffic. The certificate names api.github.com as
  // well as the alias, which is what lets an unmodified `gh` inside a task be
  // redirected by /etc/hosts and still verify the connection.
  args.push('--env', 'TLS_SELF_SIGNED=1', '--env', `TLS_SELF_SIGNED_DNS=${ROUTER_TLS_DNS_NAMES}`);

  // R8: one named volume holds every request log and the token store, so the
  // audit trail outlives the container it was produced by.
  args.push('--volume', `${ROUTER_DATA_VOLUME_NAME}:${ROUTER_DATA_MOUNT}`);

  for (const mount of credentialMounts) {
    if (mount.envVar) args.push('--env', `${mount.envVar}=${mount.target}`);
    args.push('--volume', `${mount.source}:${mount.target}${mount.readOnly ? ':ro' : ''}`);
  }
  if (env.HIVE_MIND_ROUTER_RECORD_CONVERSATIONS === '1') args.push('--env', `CONVERSATION_RECORD=${ROUTER_DATA_MOUNT}/codex-conversations.lino`);

  // The ChatGPT backend gates its newest models behind a recent client version,
  // and answers `Model not found` for them when the header is absent — which is
  // why the pin is at or above 0.120.0, where the router started sending one.
  // Its bundled default tracks a recent Codex CLI, so it is deliberately left
  // alone by default: forwarding whatever `codex` happens to be installed here
  // could send an *older* version than the router already claims and re-gate the
  // models this pin exists to reach. An operator who needs a specific one sets
  // CODEX_CLIENT_VERSION and it is passed straight through.
  const codexClientVersion = String(env?.CODEX_CLIENT_VERSION || '').trim();
  if (codexClientVersion) args.push('--env', `CODEX_CLIENT_VERSION=${codexClientVersion}`);

  args.push(...extraArgs);

  args.push(image, '-c', ROUTER_SIDECAR_BIND_COMMAND);
  // No `-p`: the endpoint is reachable only from the internal network.
  return args;
};

/**
 * Which network gives the sidecar its route to the vendor APIs.
 *
 * Docker's default bridge unless the operator names another one (a custom
 * bridge with its own DNS, say). Never the internal network: that would leave
 * the router without an upstream, which is the failure the two-network layout
 * exists to avoid.
 */
export const resolveRouterUpstreamNetwork = (env = process.env) => {
  const configured = String(env?.HIVE_MIND_ROUTER_UPSTREAM_NETWORK || '').trim();
  if (!configured || configured === ROUTER_SIDECAR_NETWORK_NAME) return ROUTER_SIDECAR_UPSTREAM_NETWORK;
  return configured;
};

/**
 * The network the sidecar was *created* on, or null when it cannot be read.
 *
 * A sidecar left behind by a release before issue #2190 was created on the
 * bridge and bound `0.0.0.0`; it is still healthy, so nothing else would
 * notice. This is what lets the acquire path recognise and replace it.
 */
export const readRouterSidecarPrimaryNetwork = async ({ containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs } = {}) => {
  try {
    return (await dockerText(run, ['inspect', containerName, '--format', '{{.HostConfig.NetworkMode}}'], { timeoutMs })) || null;
  } catch {
    return null;
  }
};

/**
 * Probe the router's `/health`.
 *
 * The Formal AI sidecar shells out to `curl`; the router's runtime image is
 * `debian:trixie-slim` plus `ca-certificates` and has no curl. It does ship
 * `bun`, which is used here as the HTTP client instead of adding a dependency to
 * an image Hive Mind does not own.
 */
export const checkRouterSidecarHealth = async ({ containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs = 30_000, env = process.env, dialect = null } = {}) => {
  // /health on router 0.x, /api/health on 1.x — and a 404 either way if the
  // wrong one is asked for, which would read as "unhealthy" and stall the
  // acquire loop until it gave up (issue #2202).
  const healthPath = (dialect || resolveRouterDialect({ env }).dialect).health;
  // Issue #2190: the router no longer binds loopback, only its address on the
  // internal network, so the probe goes through the alias — the same name and
  // socket every task will use.
  const probe = `fetch("https://${ROUTER_SIDECAR_NETWORK_ALIAS}:${ROUTER_SIDECAR_PORT}${healthPath}").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`;
  // The self-signed certificate is trusted by the tasks through the CA bundle
  // they are given; the router's own image does not carry it, and this is a
  // liveness check from inside the container on an --internal network nothing
  // else can join. Verification is disabled for this one call rather than
  // shipping the CA back into an image Hive Mind does not own.
  return dockerOk(run, ['exec', '--env', 'NODE_TLS_REJECT_UNAUTHORIZED=0', containerName, 'bun', '-e', probe], { timeoutMs });
};

export const waitForRouterSidecarHealth = async ({ containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, attempts = DEFAULT_HEALTH_ATTEMPTS, delayMs = DEFAULT_HEALTH_DELAY_MS, sleepImpl = sleep, log = null, verbose = false, env = process.env, dialect = null } = {}) => {
  // Resolved once rather than per attempt: the answer cannot change between
  // them, and probing the wrong path would fail every attempt identically.
  const routes = dialect || resolveRouterDialect({ env }).dialect;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await checkRouterSidecarHealth({ containerName, run, env, dialect: routes })) {
      if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: healthy after ${attempt} attempt(s)`);
      return { healthy: true, attempts: attempt };
    }
    if (attempt < attempts) await sleepImpl(delayMs);
  }
  if (log) await routerDiagnostic(log, `⚠️ Router sidecar did not become healthy after ${attempts} attempt(s)`);
  return { healthy: false, attempts };
};

/**
 * Recover a token's id from the token itself.
 *
 * The router mints `la_sk_<jwt>` whose `sub` claim *is* the token id, and the
 * payload is plain base64url — readable without the signing secret. Reading it
 * here avoids parsing the fixed-width `router tokens list` table, whose column
 * layout is a display detail rather than an interface.
 *
 * @returns {string|null}
 */
export const decodeRouterTokenId = token => {
  const raw = String(token || '').trim();
  if (!raw.startsWith('la_sk_')) return null;
  const segments = raw.slice('la_sk_'.length).split('.');
  if (segments.length < 2) return null;
  try {
    const claims = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    return typeof claims?.sub === 'string' && claims.sub ? claims.sub : null;
  } catch {
    return null;
  }
};

/**
 * Mint one token for one task.
 *
 * R6: every task gets its own, so each has its own request log and its own
 * budget. Upstream is explicit that sharing breaks attribution: "Never share one
 * token between two tasks."
 *
 * @returns {Promise<{token: string|null, tokenId: string|null, error: string|null}>}
 */
export const issueRouterTaskToken = async ({ sessionId, containerName = ROUTER_SIDECAR_CONTAINER_NAME, ttlHours = ROUTER_TOKEN_TTL_HOURS, maxRequests = ROUTER_TOKEN_MAX_REQUESTS, githubRepo = null, client, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!sessionId) return { token: null, tokenId: null, error: 'no sessionId' };
  const issueArgs = ['exec', containerName, 'router', 'tokens', 'issue', '--label', `hive-mind:${sessionId}`, '--ttl-hours', String(ttlHours)];
  if (maxRequests) issueArgs.push('--max-requests', String(maxRequests));
  if (client) issueArgs.push('--client', client);
  // Confining the token to one repository is enforced by the router itself: a
  // call about any other repository is refused with "outside this token's
  // repositories", for the git transport as well as the REST surface.
  if (githubRepo) issueArgs.push('--github-repo', githubRepo);
  try {
    // `tokens issue` prints the token and nothing else on stdout.
    const token = await dockerText(run, issueArgs, { timeoutMs });
    const tokenId = /^la_sk_[\w-]+\.[\w-]+\.[\w-]+$/u.test(token) && decodeRouterTokenId(token);
    if (!tokenId || !/^[\w-]+$/u.test(tokenId)) return { token: null, tokenId: null, error: 'Unexpected token format from router. Check issuance before retrying.' };
    if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: issued token ${tokenId || '(id unknown)'} for '${sessionId}'`);
    return { token, tokenId, error: null };
  } catch (error) {
    // The launcher can echo the entire issued credential on either stream.
    const cause = Number.isInteger(error?.code) ? 'exit ' + error.code : ['ENOENT', 'EACCES', 'ETIMEDOUT'].includes(error?.code) ? error.code : 'unknown outcome';
    return { token: null, tokenId: null, error: 'Router token issuance failed (' + cause + '). Check issuance before retrying.' };
  }
};

/**
 * Revoke a task's token.
 *
 * Best-effort by design: the token's TTL is the guarantee, this is the prompt
 * cleanup. A failure is logged and never propagated, because a task must still
 * be able to finish when the router has already gone away.
 */
export const revokeRouterTaskToken = async ({ tokenId, containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!tokenId) return { revoked: false };
  const revoked = await dockerOk(run, ['exec', containerName, 'router', 'tokens', 'revoke', tokenId], { timeoutMs });
  if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: revoke ${tokenId} → ${revoked ? 'ok' : 'failed (token still expires on its own)'}`);
  return { revoked };
};

/**
 * Close out a lease whose task has ended.
 *
 * Order matters: the session data is copied out of the task container while the
 * router is still up to receive it, and only then is the token revoked. Both
 * steps are best-effort and neither can keep a dead lease alive.
 */
export const finalizeEndedLease = async ({ lease, env = process.env, run = execFileAsync, timeoutMs, log = null, verbose = false, drain = drainTaskSessionData } = {}) => {
  const drained = await drain({ sessionId: lease?.sessionId, env, run, timeoutMs, log, verbose });
  if (drained?.error && log) await routerDiagnostic(log, `⚠️ Could not archive session data for '${lease?.sessionId}': ${drained.error}`);
  const revoked = await revokeRouterTaskToken({ tokenId: lease?.tokenId, run, timeoutMs, log, verbose });
  return { drained, ...revoked };
};

/** Re-derive the sidecar record from Docker, revoking the tokens of leases that died. */
export const reconcileRouterSidecar = async ({ env = process.env, fsImpl = fs, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  const state = await readRouterSidecarState({ env, fsImpl });
  const leases = await reconcileSidecarLeases(state.leases, {
    run,
    timeoutMs,
    log,
    verbose,
    logPrefix: LOG_PREFIX,
    onDropped: lease => finalizeEndedLease({ lease, env, run, timeoutMs, log, verbose }),
  });
  const container = await inspectDockerContainer(ROUTER_SIDECAR_CONTAINER_NAME, { run, timeoutMs });
  const next = {
    ...state,
    leases,
    image: container.exists ? container.image : state.image,
    imageDigest: container.exists ? container.imageDigest : state.imageDigest,
    startedAt: container.running ? state.startedAt : null,
  };
  await writeRouterSidecarState(next, { env, fsImpl });
  return { state: next, container, leaseCount: leases.length };
};

/**
 * Stop and remove the sidecar and its network.
 *
 * The data volume is deliberately left in place: it is the audit trail (R8), and
 * the point of the feature is that it outlives the tasks it recorded.
 */
export const stopRouterSidecar = async ({ env = process.env, fsImpl = fs, run = execFileAsync, timeoutMs, log = null, verbose = false, reason = 'idle' } = {}) => {
  const state = await readRouterSidecarState({ env, fsImpl });
  if (state.leases.length) throw new Error('Sidecar removal refused while leases remain');
  const options = { run, timeoutMs, label: ROUTER_SIDECAR_LABEL, name: ROUTER_SIDECAR_CONTAINER_NAME, network: ROUTER_SIDECAR_NETWORK_NAME };
  const outcome = await removeSidecar(options);
  const networkWarning = await removeSidecarNetwork(options);
  const warnings = [...(outcome.warnings ?? []), networkWarning].filter(Boolean);
  for (const warning of warnings) if (log) await routerDiagnostic(log, '⚠️ Sidecar cleanup: ' + warning);
  await writeRouterSidecarState({ ...state, startedAt: null, leases: [] }, { env, fsImpl });
  if (log) await routerDiagnostic(log, `🛑 Router sidecar stopped (${reason}); data volume '${ROUTER_DATA_VOLUME_NAME}' preserved for audit`);
  if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: removed container=${outcome.stopped} checked network='${ROUTER_SIDECAR_NETWORK_NAME}'`);
  return { stopped: outcome.stopped, warnings };
};

/**
 * Ensure a healthy sidecar exists, then mint this task's token.
 *
 * Must run *before* the task container's command is released by the start gate,
 * because the token and endpoint are part of the environment that container is
 * created with.
 *
 * @returns {Promise<{baseUrl: string|null, token: string|null, tokenId: string|null, leaseCount: number, external: boolean, error: string|null}>}
 */
const resolveOptionalRouterCredentialMounts = async ({ mounts, tool, resolveMountSources }) => {
  if (!mounts.length) return [];
  try {
    return await resolveMountSources(mounts);
  } catch (error) {
    if (!(error instanceof DockerMountBackingError) || !error.unmappedSources?.length) throw error;
    const unmapped = new Set(error.unmappedSources);
    const normalizedTool = String(tool || '').toLowerCase();
    const requiredForTool = mounts.some(mount => unmapped.has(mount.source) && mount.envVar && ((normalizedTool === 'claude' && mount.envVar === 'CLAUDE_CONFIG_DIR') || ((normalizedTool === 'gemini' || normalizedTool === 'antigravity') && mount.envVar === 'GEMINI_CLI_HOME') || (normalizedTool === 'qwen' && mount.envVar === 'QWEN_HOME')));
    if (requiredForTool) throw error;
    const remaining = mounts.filter(mount => !unmapped.has(mount.source));
    if (!remaining.length) throw error;
    return await resolveMountSources(remaining);
  }
};

export const acquireRouterSidecar = async ({ sessionId, githubRepo = null, tool, catalogueClient, env = process.env, fsImpl = fs, run = execFileAsync, timeoutMs, imageTimeoutMs = DEFAULT_IMAGE_TIMEOUT_MS, homeDir = os.homedir(), existsSync: exists = pathExists, resolveCodexMounts = null, resolveCredentialMounts = null, log = null, verbose = false, now = () => new Date(), healthAttempts, healthDelayMs, sleepImpl = sleep, lockOptions = {} } = {}) => {
  if (!sessionId) throw new Error('acquireRouterSidecar requires a sessionId');

  const endpoint = resolveRouterBaseUrl({ env });
  if (endpoint.error) return { baseUrl: null, token: null, tokenId: null, leaseCount: 0, external: true, error: endpoint.error };
  if (endpoint.external) {
    // An operator-run router is not ours to start, and we hold no admin
    // credential for it, so the token has to be supplied alongside the URL.
    const token = String(env?.HIVE_MIND_ROUTER_TOKEN || '').trim();
    if (!validRouterToken(token)) return { baseUrl: null, token: null, tokenId: null, leaseCount: 0, external: true, error: 'HIVE_MIND_ROUTER_URL is set but HIVE_MIND_ROUTER_TOKEN is empty or invalid' };
    if (log) await routerDiagnostic(log, '⚠️ Using an external router: the token is shared by every task, so per-task attribution (issue #2164, R6) does not apply');
    return { baseUrl: endpoint.baseUrl, token, tokenId: decodeRouterTokenId(token), leaseCount: 0, external: true, error: null };
  }

  if (!isRouterSidecarEnabled(env)) {
    return { baseUrl: null, token: null, tokenId: null, leaseCount: 0, external: false, error: 'HIVE_MIND_ROUTER_SIDECAR is disabled but no HIVE_MIND_ROUTER_URL was provided' };
  }

  try {
    routerSidecarExtraArgs(env);
  } catch {
    return { baseUrl: null, token: null, tokenId: null, leaseCount: 0, external: false, error: 'Router extra resource arguments are invalid; only documented resource limits are supported.' };
  }

  return withRouterSidecarLock(async () => {
    const image = resolveRouterSidecarImage(env);

    await ensureInternalDockerNetwork({ name: ROUTER_SIDECAR_NETWORK_NAME, label: ROUTER_SIDECAR_LABEL, run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });
    await ensureDockerVolume({ name: ROUTER_DATA_VOLUME_NAME, label: ROUTER_SIDECAR_LABEL, role: 'data', run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });

    const reconciled = await reconcileRouterSidecar({ env, fsImpl, run, timeoutMs, log, verbose });
    const state = reconciled.state;
    const { secret: tokenSecret } = resolveRouterTokenSecret({ state, env });

    let container = reconciled.container;
    let startedAt = state.startedAt;
    const defaultMountResolver = run === execFileAsync ? mounts => resolveDockerIsolationMountSources({ mounts, image: getDockerIsolationImage({ env }), env }) : async mounts => mounts;
    const codexMountResolver = resolveCodexMounts ?? defaultMountResolver;
    const credentialMountResolver = resolveCredentialMounts ?? defaultMountResolver;
    const codexMounts = await prepareRouterCodexMounts({ homeDir, env, exists });
    const resolvedCodexMounts = codexMounts.length ? await codexMountResolver(codexMounts) : [];
    const codexAuth = resolvedCodexMounts.some(mount => mount.envVar === 'CODEX_HOME');
    const user = codexAuth && process.getuid() !== 0 ? `${process.getuid()}:${process.getgid()}` : undefined;
    const removeIdle = async (allowStop = true) => {
      if (state.leases.length) throw new Error('Router removal refused while leases remain');
      const outcome = await removeSidecar({ name: ROUTER_SIDECAR_CONTAINER_NAME, label: ROUTER_SIDECAR_LABEL, run, timeoutMs, allowStop });
      for (const warning of outcome.warnings ?? []) await routerDiagnostic(log, '⚠️ Sidecar cleanup: ' + warning);
      return outcome;
    };
    const verifyStorage = () => verifyRouterSidecarStorage({ run, timeoutMs, codexMounts: resolvedCodexMounts, recordConversations: env.HIVE_MIND_ROUTER_RECORD_CONVERSATIONS === '1', user });

    // Issue #2190: a router created before the internal-only bind is still
    // "running" and healthy, but it listens on the bridge as well. Replace it
    // the moment nothing is leased on it; while tasks still hold leases the
    // restart would cut them off, so it is only reported.
    if (container.running) {
      const primaryNetwork = await readRouterSidecarPrimaryNetwork({ run, timeoutMs });
      if (primaryNetwork && primaryNetwork !== ROUTER_SIDECAR_NETWORK_NAME) {
        if (state.leases.length === 0) {
          if (log) await routerDiagnostic(log, `🔀 Router sidecar was created on '${primaryNetwork}' and listens beyond the internal network; restarting it bound to '${ROUTER_SIDECAR_NETWORK_NAME}' only (issue #2190)`);
          await removeIdle();
          container = { exists: false, running: false, image: null, imageDigest: null };
        } else if (log) {
          await routerDiagnostic(log, `⚠️ Router sidecar was created on '${primaryNetwork}' and is reachable from it; it will be restarted on the internal network once its ${state.leases.length} lease(s) end (issue #2190)`);
        }
      }
    }

    if (container.running && !(await verifyStorage()).valid && state.leases.length === 0) {
      if (!(await removeIdle()).stopped) {
        return { baseUrl: null, token: null, tokenId: null, leaseCount: 0, external: false, error: 'Router sidecar storage settings changed and the previous sidecar could not be removed.' };
      }
      container = { exists: false, running: false, image: null, imageDigest: null };
    }

    if (!container.running) {
      if (container.exists) await removeIdle(false);
      if (!(await readDockerImageDigest(image, { run, timeoutMs }))) {
        if (log) await routerDiagnostic(log, `📦 Pulling router image ${image}…`);
        if (!(await dockerOk(run, ['pull', image], { timeoutMs: imageTimeoutMs }))) {
          return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: `could not pull router image ${image}` };
        }
      }

      const rawCredentialMounts = await getRouterCredentialMounts({ homeDir, existsSync: exists });
      const credentialMounts = await resolveOptionalRouterCredentialMounts({ mounts: rawCredentialMounts, tool, resolveMountSources: credentialMountResolver });
      credentialMounts.push(...resolvedCodexMounts);
      // A GitHub credential alone would leave the router with nothing to answer
      // a model request with, so it does not count towards this check. Only a
      // Codex task may rely on an API-key provider in Router's durable store.
      if (!hasVendorCredential(credentialMounts) && !isRouterCodexApiKeyDeployment({ env, tool })) {
        return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: 'no vendor credential directory found to mount into the router (looked for ~/.claude, ~/.gemini, ~/.qwen and ~/.codex/.hive-mind-auth)' };
      }

      try {
        if (user) {
          // A legacy root-run sidecar can leave private audit and token data.
          // Migrate only the Router-owned named volume, before mounting any credentials.
          await dockerText(run, ['run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'sh', '--volume', `${ROUTER_DATA_VOLUME_NAME}:${ROUTER_DATA_MOUNT}`, image, '-c', 'find "$2" -xdev -uid 0 -exec chown -h "$1" {} +', 'sh', user, ROUTER_DATA_MOUNT], { timeoutMs });
        }
        await dockerText(run, buildRouterSidecarRunArgs({ image, tokenSecret, credentialMounts, user, env }), { timeoutMs });
      } catch (error) {
        // A failed launch might be a name conflict. Reconcile ownership on the next acquisition.
        return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: dockerErrorMessage(error) };
      }
      startedAt = now().toISOString();
      if (log) await routerDiagnostic(log, `🔀 Router sidecar started with ${credentialMounts.length} credential mount(s); tasks will not receive vendor credentials directly`);
    }

    // The upstream route. Additive, and a no-op when already attached, so it is
    // safe on every acquire — including the ones that reuse a running
    // container. Fail closed when it cannot be made: a router without a route
    // to the vendor APIs answers every request with an error, and a task would
    // sit on it until its own timeouts gave up.
    const upstream = await attachDockerNetwork({ network: resolveRouterUpstreamNetwork(env), container: ROUTER_SIDECAR_CONTAINER_NAME, run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });
    if (!upstream.attached) {
      // Only tear the container down when nobody else is on it; a lease held
      // by another task means its router is already serving.
      if (state.leases.length === 0) await removeIdle();
      return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: `router sidecar could not be connected to its upstream network '${resolveRouterUpstreamNetwork(env)}': ${upstream.error}` };
    }
    // Same for the internal network, which is normally already the primary one
    // (issue #2190); this keeps a container that lost it re-attachable.
    const internal = await attachDockerNetwork({ network: ROUTER_SIDECAR_NETWORK_NAME, container: ROUTER_SIDECAR_CONTAINER_NAME, alias: ROUTER_SIDECAR_NETWORK_ALIAS, run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });

    if (!internal.attached) return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: 'Router internal network attachment failed: ' + internal.error };
    const health = await waitForRouterSidecarHealth({ run, attempts: healthAttempts, delayMs: healthDelayMs, sleepImpl, log, verbose, env });
    if (!health.healthy) {
      return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: 'router sidecar did not become healthy' };
    }

    const storage = await verifyStorage();
    if (!storage.valid) return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: storage.error };

    // The recorder's Router image requires a token bound to the client dialect.
    // Agent uses the Anthropic route, and Antigravity uses the Gemini route.
    const client = catalogueClient ?? (env.HIVE_MIND_ROUTER_RECORD_CONVERSATIONS === '1' ? ({ agent: 'claude', antigravity: 'gemini' }[tool] ?? tool) : undefined);
    const issued = await issueRouterTaskToken({ sessionId, githubRepo, client, run, timeoutMs, log, verbose });
    if (issued.error || !issued.token) {
      return { baseUrl: null, token: null, tokenId: null, leaseCount: state.leases.length, external: false, error: issued.error || 'router issued no token' };
    }

    container = await inspectDockerContainer(ROUTER_SIDECAR_CONTAINER_NAME, { run, timeoutMs });
    const leases = [...state.leases.filter(lease => lease.sessionId !== sessionId), { sessionId, tokenId: issued.tokenId, acquiredAt: now().toISOString(), containerSeen: false, launcher: describeLeaseLauncher() }];
    await writeRouterSidecarState({ ...state, leases, tokenSecret, startedAt, image: container.image, imageDigest: container.imageDigest, lastUpdate: now().toISOString() }, { env, fsImpl });

    return { baseUrl: getInternalRouterBaseUrl(), token: issued.token, tokenId: issued.tokenId, leaseCount: leases.length, external: false, error: null };
  }, lockOptions);
};

/**
 * The router's self-signed CA, as PEM.
 *
 * Generated on first start and kept in the data volume, so it survives a
 * restart and every task in a fleet trusts the same authority.
 *
 * @returns {Promise<string|null>} null when the router has no TLS CA to print
 */
export const readRouterCaCertificate = async ({ containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs } = {}) => {
  try {
    const pem = await dockerText(run, ['exec', containerName, 'router', 'tls', 'ca'], { timeoutMs });
    return pem.includes('BEGIN CERTIFICATE') ? pem : null;
  } catch {
    return null;
  }
};

/**
 * The sidecar's address on the internal network.
 *
 * Needed because the interception is by name: the task's `/etc/hosts` has to
 * name an address, and the alias it would otherwise resolve through is exactly
 * what must not be attached to the router (see lib/router/isolation.mjs).
 *
 * @returns {Promise<string|null>}
 */
export const readRouterNetworkIp = async ({ containerName = ROUTER_SIDECAR_CONTAINER_NAME, network = ROUTER_SIDECAR_NETWORK_NAME, run = execFileAsync, timeoutMs } = {}) => {
  try {
    const address = await dockerText(run, ['inspect', '--format', `{{ with index .NetworkSettings.Networks "${network}" }}{{ .IPAddress }}{{ end }}`, containerName], { timeoutMs });
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(address) ? address : null;
  } catch {
    return null;
  }
};

/**
 * Store an upstream provider in the router (R11).
 *
 * Idempotent in practice: re-adding the same name overwrites the entry, so an
 * acquire that reuses a running sidecar can call this unconditionally.
 *
 * @returns {Promise<{registered: boolean, error: string|null}>}
 */
export const registerRouterProvider = async ({ providerArgs, containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!providerArgs?.length) return { registered: false, error: 'no provider arguments' };
  try {
    // `docker exec` bypasses the image entrypoint, so the binary is named again.
    await dockerText(run, ['exec', containerName, 'router', ...providerArgs], { timeoutMs });
  } catch (error) {
    return { registered: false, error: dockerErrorMessage(error) };
  }
  if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: registered provider '${providerArgs[providerArgs.indexOf('--name') + 1]}'`);
  return { registered: true, error: null };
};

/**
 * Put the router itself on another sidecar's internal network.
 *
 * Needed for R11: the router has to be able to resolve
 * `link-assistant-formal-ai` before it can forward anything to it. No alias is
 * requested — nothing on that network calls the router by name.
 */
export const attachRouterToNetwork = async ({ network, containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!network) return { attached: false, error: 'no network' };
  return attachDockerNetwork({ network, container: containerName, run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });
};

/** Attach a task container to the router network so it can resolve the alias. */
export const attachTaskToRouterNetwork = async ({ sessionId, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!sessionId) return { attached: false, error: 'no sessionId' };
  return attachDockerNetwork({ network: ROUTER_SIDECAR_NETWORK_NAME, container: sessionId, run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX });
};

/**
 * Finish wiring a task container: trust the router's CA, resolve
 * `api.github.com` to it, and (for codex) write the provider entry that points
 * the CLI at it.
 *
 * This runs as root through `docker exec` while the start gate still holds the
 * task command, because none of it can be expressed as a `docker run` flag
 * start-command forwards, and the CA does not exist until the router has
 * started. Failure is reported rather than swallowed: a task that does not
 * trust the CA cannot reach any model, so the caller stops it (fail closed).
 *
 * @returns {Promise<{wired: boolean, error: string|null}>}
 */
export const wireRouterTaskContainer = async ({ sessionId, tool = 'claude', baseUrl = getInternalRouterBaseUrl(), githubMode = 'transparent', dialect = null, homeDir = TASK_CONTAINER_HOME, containerName = ROUTER_SIDECAR_CONTAINER_NAME, run = execFileAsync, timeoutMs, log = null, verbose = false } = {}) => {
  if (!sessionId) return { wired: false, error: 'no sessionId' };
  const caCertificate = await readRouterCaCertificate({ containerName, run, timeoutMs });
  if (!caCertificate) return { wired: false, error: 'the router printed no TLS CA (`router tls ca`), so the task could not be given anything to trust' };
  const routerIp = githubMode === 'transparent' ? await readRouterNetworkIp({ containerName, run, timeoutMs }) : null;
  if (githubMode === 'transparent' && !routerIp) return { wired: false, error: `the router has no address on '${ROUTER_SIDECAR_NETWORK_NAME}', so api.github.com could not be pointed at it` };
  const script = buildRouterTaskWiringScript({ routerIp, caCertificate, homeDir, tool, baseUrl, githubMode, dialect });
  try {
    await dockerText(run, ['exec', '--user', '0', sessionId, 'sh', '-c', script], { timeoutMs });
  } catch (error) {
    return { wired: false, error: dockerErrorMessage(error) };
  }
  if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: wired '${sessionId}' (CA installed, github=${githubMode}${routerIp ? ` via ${routerIp}` : ''})`);
  return { wired: true, error: null };
};

/**
 * Revoke this task's token, drop its lease, and stop the sidecar when it was the
 * last one (R5).
 *
 * @returns {Promise<{leaseCount: number, stopped: boolean, revoked: boolean}>}
 */
export const releaseRouterSidecar = async ({ sessionId, expectedTokenId, env = process.env, fsImpl = fs, run = execFileAsync, timeoutMs, log = null, verbose = false, lockOptions = {} } = {}) => {
  if (!isRouterSidecarEnabled(env) || resolveRouterBaseUrl({ env }).external) return { leaseCount: 0, stopped: false, revoked: false };

  return withRouterSidecarLock(async () => {
    const state = await readRouterSidecarState({ env, fsImpl });
    const released = state.leases.find(lease => lease.sessionId === sessionId);
    if (expectedTokenId && released?.tokenId !== expectedTokenId) return { leaseCount: state.leases.length, stopped: false, revoked: false };
    const { revoked } = released ? await finalizeEndedLease({ lease: released, env, run, timeoutMs, log, verbose }) : { revoked: false };

    const remaining = await reconcileSidecarLeases(
      state.leases.filter(lease => lease.sessionId !== sessionId),
      { run, timeoutMs, log, verbose, logPrefix: LOG_PREFIX, onDropped: lease => finalizeEndedLease({ lease, env, run, timeoutMs, log, verbose }) }
    );
    await writeRouterSidecarState({ ...state, leases: remaining }, { env, fsImpl });

    if (remaining.length > 0) {
      if (verbose && log) await routerDiagnostic(log, `[VERBOSE] ${LOG_PREFIX}: '${sessionId}' released; ${remaining.length} lease(s) still hold the sidecar up`);
      return { leaseCount: remaining.length, stopped: false, revoked };
    }

    const { stopped } = await stopRouterSidecar({ env, fsImpl, run, timeoutMs, log, verbose, reason: 'last task finished' });
    return { leaseCount: 0, stopped, revoked };
  }, lockOptions);
};
