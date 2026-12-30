import { completeGitOutput } from '../../git/verified-output.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { hostingEnvironment, hostingEnvNames } from '../../git-hosting/hosts.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { credentials, missingFeature } from '../../git-hosting/transport.mjs';
/**
 * `gh` must work inside every AI tool session, with the exact environment the
 * tool process receives.
 *
 * Issue #2314: the Scala run (`--tool agent --model formal-ai`) relocated
 * `XDG_CONFIG_HOME` so the Agent CLI would read a generated config. `gh` honours
 * `XDG_CONFIG_HOME` too, so inside the session it no longer found
 * `~/.config/gh/hosts.yml`: the very first `gh issue view` printed "To get
 * started with GitHub CLI, please run: gh auth login" and the model gave up with
 * `planned_not_executed`. The Kotlin and Rust sessions, started minutes earlier
 * from the same container, used `gh` without trouble.
 *
 * Whatever a tool environment changes, `gh` keeps the operator's identity:
 * `GH_CONFIG_DIR` pins the config directory it had before, and `GH_TOKEN`
 * carries the token `gh auth token` resolves there. The environment is then
 * checked with `gh auth status` before the tool starts, so a broken setup fails
 * fast with a clear message instead of being discovered by the model.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2314
 */

import { collectErrorText } from '../../runtime/errors/transient-errors.mjs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { wrapRunnerWithTransientRetry } from '../operation-retry.mjs';

// Issue #3552: `gh auth status` reaches the API, so it is retried on transient faults. The
// rate-limit policy is loaded on first use: its config/lino imports fetch use-m, and the
// isolation runner imports this module and must stay offline.
const execFileAsync = wrapRunnerWithTransientRetry(promisify(execFile), { retryGh: async (fn, options) => (await import('../rate-limit.mjs')).ghWithRateLimitRetry(fn, options) });
const GH_TIMEOUT_MS = 30_000;

// promisified execFile rejects on failure and omits code on success. Test
// doubles and other runners may resolve a failure or an incomplete capture.
function probeOutput(result) {
  if (!completeGitOutput({ code: 0, ...result })) throw Object.assign(new Error('Incomplete credential probe'), { stderr: result?.stderr });
  return result.stdout.toString().trim();
}

/** Names that must never be rendered into a logged command line. */
export const SECRET_TOOL_ENV_NAMES = hostingEnvNames;

/** The directory `gh` reads in `env`: `GH_CONFIG_DIR`, else `$XDG_CONFIG_HOME/gh`, else `~/.config/gh`. */
export const resolveGhConfigDir = (env = process.env, realHome = homedir()) => env.GH_CONFIG_DIR?.trim() || join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || realHome, '.config'), 'gh');

/**
 * The variables that keep `gh` authenticated as the operator, resolved from the
 * environment solve itself runs with (before any tool-specific override).
 *
 * @param {Object} [params]
 * @param {Object} [params.env] - solve's own environment
 * @param {Function} [params.run] - `execFile`-like (file, args, options) => {stdout}
 * @returns {Promise<{GH_CONFIG_DIR: string, GH_TOKEN?: string}>}
 */
export const resolveGhAuthEnv = async ({ env = process.env, run = execFileAsync } = {}) => {
  const ghEnv = { GH_CONFIG_DIR: resolveGhConfigDir(env) };
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (token) return { ...ghEnv, GH_TOKEN: token };
  try {
    const token = probeOutput(await run('gh', ['auth', 'token', '--hostname', 'github.com'], { env, timeout: GH_TIMEOUT_MS }));
    if (/^\S+$/.test(token)) ghEnv.GH_TOKEN = token;
  } catch {
    // `gh auth status` below reports the problem with a usable message.
  }
  return ghEnv;
};

/**
 * Fail fast unless `gh auth status` succeeds with `toolEnv`.
 *
 * @param {Object} params
 * @param {Object} params.toolEnv - the complete environment the tool process gets
 * @param {string} [params.tool] - for the error message
 * @param {Function} [params.run]
 */
export const assertGhAuthenticatedInToolEnv = async ({ toolEnv, tool = 'the AI tool', run = execFileAsync }) => {
  try {
    probeOutput(await run('gh', ['auth', 'status', '--hostname', 'github.com'], { env: toolEnv, timeout: GH_TIMEOUT_MS }));
  } catch (error) {
    if (error && missingFeature(error) && credentials('github', toolEnv).token) {
      const { getProvider } = await import('../../git-hosting/index.mjs');
      await getProvider('github', { env: toolEnv, apiOnly: true }).verifyAuth();
      return;
    }
    // Only presence is reported: values read from the environment stay out of
    // error messages, which callers print as-is.
    const denied = /not logged (?:in|into)|gh auth login|token.*invalid|bad credentials|HTTP 401\b/i.test(collectErrorText(error) || '');
    const summary = denied ? 'gh is not authenticated' : 'gh authentication could not be verified';
    let detail = diagnoseFailure('GitHub authentication probe', error).message;
    for (const value of [toolEnv?.GH_CONFIG_DIR, toolEnv?.GH_TOKEN, toolEnv?.GITHUB_TOKEN]) {
      if (value) detail = detail.replaceAll(value, '[withheld]');
    }
    throw Object.assign(new Error(`${summary} in the environment ${tool} will run with (GH_CONFIG_DIR ${toolEnv?.GH_CONFIG_DIR ? 'set' : 'unset'}, GH_TOKEN ${toolEnv?.GH_TOKEN ? 'set' : 'unset'}): ${detail}`), { code: denied ? 'GH_AUTH_REQUIRED' : 'GH_AUTH_UNVERIFIED' });
  }
};

/**
 * Resolve the `gh` variables for a tool environment and verify them.
 *
 * @param {Object} params
 * @param {Object} [params.env] - solve's own environment
 * @param {Object} [params.toolEnv] - variables the tool gets on top of `env`
 * @param {string} [params.tool]
 * @param {Function} [params.run]
 * @returns {Promise<Object>} the variables to add to the tool environment
 */
export const prepareToolGhAuth = async ({ env = process.env, toolEnv = {}, tool, run = execFileAsync } = {}) => {
  const host = currentHost();
  if (host.name !== 'github') {
    const vars = hostingEnvironment(host.name, env);
    if (host.name === 'gitlab') {
      const { token } = credentials(host.name, env);
      if (token) vars.GITLAB_TOKEN = token;
      else {
        try {
          vars.GITLAB_TOKEN = probeOutput(await run('glab', ['config', 'get', 'token', '--host', host.hostname], { env, timeout: GH_TIMEOUT_MS }));
        } catch {
          throw Object.assign(new Error('Could not verify GitLab credentials'), { code: 'GITLAB_AUTH_UNVERIFIED' });
        }
      }
    }
    if (!/^\S+$/.test(credentials(host.name, vars).token || '')) throw new Error(`Missing ${host.displayName} credentials for ${tool || 'the AI tool'}`);
    return vars;
  }
  const ghEnv = await resolveGhAuthEnv({ env, run });
  if (toolEnv.GH_HOST || env.GH_HOST) ghEnv.GH_HOST = host.hostname;
  await assertGhAuthenticatedInToolEnv({ toolEnv: { ...env, ...toolEnv, ...ghEnv }, tool, run });
  return ghEnv;
};

export default { SECRET_TOOL_ENV_NAMES, assertGhAuthenticatedInToolEnv, prepareToolGhAuth, resolveGhAuthEnv, resolveGhConfigDir };
