import { dockerContainerAbsent, confirmedDockerResult } from '../docker/receipt.mjs';
/**
 * Launch-time policy for router isolation (issue #2164, EXPERIMENTAL).
 *
 * The lifecycle lives in `./sidecar.mjs` and the mount/endpoint
 * policy in `./isolation.mjs`; this module decides *when* they apply
 * to a launch, and is kept separate so the runner stays readable and the policy
 * is testable without Docker.
 *
 * The governing rule is that router isolation **fails closed**. `--use-router`
 * is a request to withhold the operator's subscription from the task; if the
 * router cannot be reached, launching anyway would either hand the credentials
 * over after all — exactly what was asked against — or start an agent with no
 * model at all. Neither is a useful outcome, so the launch is refused with the
 * reason on the record.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2164
 */

import { routerHostingEnv, routerHostingGrant, NO_GITHUB_REPO } from './hosting.mjs';
import { spawn as spawnChild } from 'node:child_process';
import { FORMAL_AI_SIDECAR_NETWORK_NAME, resolveFormalAiSidecarBaseUrl } from '../formal-ai/sidecar.mjs';
import { validRouterToken, buildRouterFormalAiProviderArgs, describeRouterCoverageGaps, isRouterEnabled, resolveRouterBaseUrl, resolveRouterGitHubRouting, resolveRouterTaskRoute, ROUTER_FORMAL_AI_PROVIDER_NAME } from './isolation.mjs';
import { routerDiagnostic, acquireRouterSidecar, attachRouterToNetwork, attachTaskToRouterNetwork, registerRouterProvider, releaseRouterSidecar, wireRouterTaskContainer } from './sidecar.mjs';
import { getDockerIsolationImage } from '../cli/hive/mind-image.mjs';
import { resolveDockerIsolationMountSources } from '../docker/mount-namespace.mjs';

const logToConsole = message => console.log(message);

/**
 * Mint this task's token and make sure the router is up.
 *
 * @returns {Promise<{router: object|null, error: string|null}>} `router` is null
 *   with `error` null when routing was not requested; a non-null `error` means
 *   the caller must abort the launch.
 */
export const acquireRouterForTask = async ({ backend, useRouter = false, model = null, tool = 'claude', githubRepo = null, target, routerGrant, sessionId, env = process.env, verbose = false, log = logToConsole, acquire = acquireRouterSidecar } = {}) => {
  if (backend !== 'docker' || !isRouterEnabled({ useRouter, env })) return { router: null, error: null };

  try {
    routerGrant = await routerHostingGrant(target, env, routerGrant);
  } catch (error) {
    return { router: null, error: error.message };
  }
  if (routerGrant) {
    env = routerHostingEnv(env, routerGrant);
    githubRepo = NO_GITHUB_REPO;
  }
  const route = resolveRouterTaskRoute({ tool, env });
  if (route.error) return { router: null, error: route.error };

  let acquired;
  try {
    const resolveCodexMounts = mounts => resolveDockerIsolationMountSources({ mounts, image: getDockerIsolationImage({ env }), env });
    acquired = await acquire({ sessionId, githubRepo, tool, env, verbose, log, resolveCodexMounts });
  } catch (error) {
    acquired = { error: error?.message || String(error) };
  }
  if (!confirmedDockerResult(acquired) || !validRouterToken(acquired.token)) {
    const message = `Router isolation was requested but the router is unavailable, so the task was not launched rather than being given direct access to the subscription (issue #2164): ${acquired?.error || 'no token was issued'}`;
    console.error(`[router-isolation] Session ${sessionId}: ${message}`);
    return { router: null, error: message };
  }

  const { mode: githubMode } = resolveRouterGitHubRouting({ env, external: Boolean(acquired.external) });
  if (log) {
    await routerDiagnostic(log, `🔀 [EXPERIMENTAL] Task '${sessionId}' routed through the router; vendor credentials stay in the sidecar (issue #2164)`);
    for (const gap of describeRouterCoverageGaps({ model, tool, githubMode, hosting: target?.provider, dialect: route.dialect })) {
      await routerDiagnostic(log, `⚠️ ${gap}`);
    }
  }
  // The mode and tool travel with the lease so the attach step, which runs
  // later and elsewhere, does not have to re-derive them from the environment.
  return { router: { ...acquired, githubMode, tool, dialect: route.dialect }, error: null };
};

/**
 * Teach the router about the Formal AI sidecar so `--model formal-ai` is served
 * through the router as well (R11).
 *
 * Two steps, both needed and both cheap to repeat: the router joins the Formal
 * AI network (it is otherwise on its own network and the default bridge, and
 * cannot resolve the alias), and the sidecar is stored as an OpenAI-compatible
 * provider. The stored entry does not pin the router — with the default
 * `UPSTREAM_PROVIDER=auto` it dispatches on the model id in the request, so a
 * Claude task sharing the same sidecar is unaffected. Measured end to end in
 * experiments/issue-2164/probe-formal-ai-provider.sh.
 *
 * Fails closed like the rest of router isolation: a Formal AI task that cannot
 * reach Formal AI through the router would either fall back to an unmediated
 * path or have no model at all.
 *
 * @returns {Promise<string|null>} An error message, or null when there is
 *   nothing to do or the registration succeeded.
 */
export const registerFormalAiWithRouter = async ({ router, sidecar, verbose = false, log = logToConsole, attach = attachRouterToNetwork, register = registerRouterProvider } = {}) => {
  if (!router || router.external || !sidecar) return null;
  const attached = await attach({ network: FORMAL_AI_SIDECAR_NETWORK_NAME, verbose, log });
  if (!confirmedDockerResult(attached) || attached.attached !== true) return `Router isolation was requested for a Formal AI task, but the router could not join the '${FORMAL_AI_SIDECAR_NETWORK_NAME}' network, so it could not reach Formal AI (issue #2164): ${attached?.error || 'unknown error'}`;
  const providerArgs = buildRouterFormalAiProviderArgs({ baseUrl: sidecar.dnsBaseUrl || sidecar.baseUrl || resolveFormalAiSidecarBaseUrl() });
  const registered = await register({ providerArgs, verbose, log });
  if (!confirmedDockerResult(registered) || registered.registered !== true) return `Router isolation was requested for a Formal AI task, but the router refused to store it as a provider (issue #2164): ${registered?.error || 'unknown error'}`;
  if (log) await routerDiagnostic(log, `🧮 [EXPERIMENTAL] Formal AI is registered on the router as '${ROUTER_FORMAL_AI_PROVIDER_NAME}', so '--model formal-ai' is mediated and logged like every other model (issue #2164)`);
  return null;
};

/**
 * Put the freshly-created task container on the router's internal network and
 * finish wiring it up.
 *
 * Both halves happen here because both are only possible in the same window:
 * after the container exists and before the start gate releases its command.
 * An external router is reached over the default bridge and has no network of
 * ours to join, so there is nothing to attach — and no container of ours to
 * write an /etc/hosts entry into either.
 *
 * @returns {Promise<string|null>} An error message, or null when there is
 *   nothing to do or the attach succeeded.
 */
export const attachRouterTaskContainer = async ({ router, sessionId, env = process.env, verbose = false, log = logToConsole, attach = attachTaskToRouterNetwork, wire = wireRouterTaskContainer } = {}) => {
  if (!router || router.external) return null;
  const result = await attach({ sessionId, verbose, log });
  if (!confirmedDockerResult(result) || result.attached !== true) return result?.error || 'unknown error';
  const wired = await wire({ sessionId, tool: router.tool ?? 'claude', baseUrl: router.baseUrl || resolveRouterBaseUrl({ env }).baseUrl, githubMode: router.githubMode ?? 'transparent', dialect: router.dialect, verbose, log });
  return confirmedDockerResult(wired) && wired.wired === true ? null : wired?.error || 'unknown error';
};

/** Revoke the task's token and release its lease. Never throws: a failed release must not mask a launch error. */
export const releaseRouterForTask = async ({ router, sessionId, env = process.env, verbose = false, log = logToConsole, release = releaseRouterSidecar } = {}) => {
  if (!router || router.external) return null;
  try {
    return await release({ sessionId, expectedTokenId: router.tokenId, env, verbose, log });
  } catch (error) {
    console.error(`[router-isolation] Could not release the router lease for '${sessionId}': ${error?.message || error}`);
    return null;
  }
};

/**
 * Revoke the task's token the moment its container stops (issue #2190).
 *
 * Until now a token outlived its task: it was revoked by the next acquire's
 * reconcile or by the maintenance tick, minutes later, and the TTL (24 h /
 * 5000 requests) was the only hard bound. `docker wait` blocks until the
 * container exits — for any reason: normal end, crash, `docker rm -f`, host
 * signal — and returns at once when the container is already gone, so a single
 * unref'd child per task closes that window without polling. Everything that
 * held the token a moment earlier is dead by the time it is revoked.
 *
 * The maintenance tick and the acquire-time reconcile stay as backstops for
 * the case where this process itself dies before the task does.
 *
 * @returns {{ done: Promise<{released: boolean, reason: string}>, stop: () => void }|null}
 *   null for an external router or a task with no session (nothing to watch).
 */
export const watchRouterTaskContainer = ({ router, sessionId, env = process.env, verbose = false, log = logToConsole, spawn = spawnChild, release = releaseRouterForTask } = {}) => {
  if (!router || router.external || !sessionId) return null;
  let child;
  try {
    // hive-exec-timeout-ok: `docker wait` lasts as long as the task container; stop() kills it
    child = spawn('docker', ['wait', sessionId], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    console.error(`[router-isolation] Could not start 'docker wait ${sessionId}', the token will be revoked by the next maintenance tick instead: ${error?.message || error}`);
    return null;
  }
  let stdout = '';
  let stderr = '';
  let cancelled = false;
  child.stdout?.on('data', chunk => {
    if (stdout.length < 1024) stdout += chunk.toString().slice(0, 1024);
  });
  child.stderr?.on('data', chunk => {
    if (stderr.length < 1024) stderr += chunk.toString().slice(0, 1024);
  });
  const done = new Promise(resolve => {
    let settled = false;
    const finish = async (ended, reason) => {
      if (settled) return;
      settled = true;
      if (!ended) return resolve({ released: false, reason });
      try {
        const receipt = await release({ router, sessionId, env, verbose, log });
        const released = confirmedDockerResult(receipt) && receipt.revoked === true;
        resolve({ released, reason: released ? reason : reason + ' (revocation unconfirmed)' });
      } catch {
        resolve({ released: false, reason: reason + ' (revocation failed)' });
      }
    };
    child.on('error', () => finish(false, 'docker wait could not run'));
    child.on('close', (code, signal) => {
      if (cancelled) return finish(false, 'watcher stopped');
      const exitStatus = stdout.trim();
      if (dockerContainerAbsent(sessionId, { code, signal, stdout, stderr })) return finish(true, stderr.trim());
      if (signal || code !== 0 || !/^\d{1,3}$/.test(exitStatus) || Number(exitStatus) > 255 || stderr.trim()) return finish(false, 'docker wait did not confirm exit, maintenance will recheck');
      return finish(true, `container ${sessionId} exited with status ${exitStatus}`);
    });
  });
  // Never keep the bot alive for a task: the token is also revoked by the
  // maintenance tick if this process goes first.
  child.unref();
  child.stdout?.unref?.();
  child.stderr?.unref?.();
  return {
    done,
    stop: () => {
      cancelled = true;
      try {
        child.kill();
      } catch {
        // already gone
      }
    },
  };
};

export default { acquireRouterForTask, attachRouterTaskContainer, registerFormalAiWithRouter, releaseRouterForTask, watchRouterTaskContainer };
