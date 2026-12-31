import { confirmedDockerResult } from '../docker/receipt.mjs';
/**
 * Glue between the Docker isolation runner and the on-demand Formal AI sidecar
 * (issue #2146, PR #2147 review).
 *
 * The lifecycle itself lives in `./sidecar.mjs`; this module is
 * the launch-time policy, kept separate so the runner stays readable and so the
 * policy can be tested without launching a container:
 *
 *   - a Formal AI task takes a lease *before* the container is created, because
 *     the endpoint has to be in the task's environment;
 *   - the container is attached to the internal network while the start gate
 *     still holds the task command back;
 *   - anything that goes wrong fails the launch closed, because issue #2146
 *     forbids a Formal AI task from silently continuing on another model.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 */

import { buildFormalAiSidecarProvenanceEnv, FORMAL_AI_SIDECAR_WARNING_ENV } from './runtime.mjs';

export { FORMAL_AI_SIDECAR_WARNING_ENV };
import { acquireFormalAiSidecar, attachTaskToFormalAiNetwork, isFormalAiSidecarEnabled, isFormalAiTask, releaseFormalAiSidecar } from './sidecar.mjs';

const logToConsole = message => console.log(message);

/**
 * Take a sidecar lease when this task will be driven by Formal AI.
 *
 * @returns {Promise<{sidecar: object|null, error: string|null}>} `sidecar` is
 *   null when Formal AI is not involved (with `error` null) or when the sidecar
 *   refused to start (with `error` set — the caller must abort the launch).
 */
export const acquireFormalAiSidecarForTask = async ({ backend, args = [], model = null, tool = null, sessionId, env = process.env, verbose = false, log = logToConsole, acquire = acquireFormalAiSidecar } = {}) => {
  if (backend !== 'docker' || !isFormalAiTask({ args, model }) || !isFormalAiSidecarEnabled(env)) return { sidecar: null, error: null };
  try {
    const sidecar = await acquire({ sessionId, tool, model, env, verbose, log });
    if (!confirmedDockerResult(sidecar) || typeof sidecar.baseUrl !== 'string' || !sidecar.baseUrl.trim()) throw new Error('Formal AI did not confirm an endpoint');
    return { sidecar, error: null };
  } catch (error) {
    const message = `Formal AI sidecar could not be started, so the task was not launched (issue #2146): ${error?.message || error}`;
    // Issue #2154: this used to be returned and nothing else. The reply went to
    // Telegram, the session was untracked, and the bot log showed only the
    // untracking — so the operator could see that a task had vanished but never
    // why. Every refusal is now on the record, with the session UUID that names
    // the task in `$ --list` and in the session store.
    console.error(`[formal-ai-isolation] Session ${sessionId}: ${message}`);
    return { sidecar: null, error: message };
  }
};

/**
 * The environment a Formal AI task is launched with.
 *
 * Besides the endpoint, this carries the identity of the image the lease pinned
 * (issue #2208). The runtime inside the container still asks the endpoint which
 * release is answering; these values let it refuse when the answer is not the
 * accepted image Hive Mind leased, and let the task record the digest rather
 * than a mutable tag.
 *
 * It also carries the sidecar's logging warning (issue #3583), so a sidecar
 * that cannot write its logs or memory is reported in the task's solve log and
 * not only in the bot log.
 *
 * @returns {object} The task environment (`env` itself when Formal AI is not involved).
 */
export const buildFormalAiTaskEnv = ({ sidecar, env = process.env } = {}) => {
  if (!sidecar) return env;
  const taskEnv = { ...env, HIVE_MIND_FORMAL_AI_BASE_URL: sidecar.baseUrl, ...buildFormalAiSidecarProvenanceEnv(sidecar) };
  // Issue #3583: a lease never inherits the warning of an earlier one from the host env.
  delete taskEnv[FORMAL_AI_SIDECAR_WARNING_ENV];
  if (sidecar.loggingWarning) taskEnv[FORMAL_AI_SIDECAR_WARNING_ENV] = sidecar.loggingWarning;
  return taskEnv;
};

/**
 * Add the internal Formal AI network to the freshly-created task container.
 *
 * @returns {Promise<string|null>} An error message when the task cannot reach
 *   Formal AI, or null when there is nothing to do or the attach succeeded.
 */
export const attachFormalAiTaskContainer = async ({ sidecar, sessionId, verbose = false, log = logToConsole, attach = attachTaskToFormalAiNetwork } = {}) => {
  if (!sidecar) return null;
  const result = await attach({ sessionId, verbose, log });
  return confirmedDockerResult(result) && result.attached === true ? null : result?.error || 'unknown error';
};

/** Give the lease back; never throws, because a failed release must not mask the launch error. */
export const releaseFormalAiSidecarForTask = async ({ sidecar, sessionId, env = process.env, verbose = false, log = logToConsole, release = releaseFormalAiSidecar } = {}) => {
  if (!sidecar) return null;
  try {
    return await release({ sessionId, env, verbose, log });
  } catch (error) {
    console.error(`[formal-ai-isolation] Could not release the Formal AI lease for '${sessionId}': ${error?.message || error}`);
    return null;
  }
};

export default { acquireFormalAiSidecarForTask, attachFormalAiTaskContainer, buildFormalAiTaskEnv, releaseFormalAiSidecarForTask };
