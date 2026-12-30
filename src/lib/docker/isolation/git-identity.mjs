import os from 'node:os';
import { pathExists, readableGitConfig, resolveHostGitIdentityPaths } from './git-config.mjs';
/** True when the host has a global Git config to provide to an isolated task. */
export async function hostHasMountableGitIdentity({ env = process.env, homeDir = os.homedir(), existsSync: exists = pathExists } = {}) {
  const readable = exists === pathExists ? readableGitConfig : exists;
  const present = await Promise.all(resolveHostGitIdentityPaths({ env, homeDir }).map(p => readable(p)));
  if (present.some(value => typeof value !== 'boolean')) throw new Error('Git configuration probe did not confirm presence');
  return present.some(Boolean);
}
/**
 * Startup git-identity preflight for `--isolation docker`.
 *
 * A docker-isolated child container inherits its host's global Git config.
 * If the host has no identity to provide, the
 * child `solve` aborts with "Git identity not configured" even though gh is
 * authenticated — the exact failure in issue #1939.
 *
 * This makes the deployment self-healing: when the host has no mountable git
 * identity but `gh-setup-git-identity` is installed (the Hive Mind images bake
 * it in) and gh is authenticated, it derives an identity from the gh account so
 * the mount has something to propagate. The repair is idempotent — it runs only
 * when no identity exists, so it never overwrites a configured one — and
 * best-effort: any failure degrades to a loud, actionable warning rather than a
 * thrown error. When neither a host identity nor a repair is possible, the
 * warning tells the operator exactly how to fix it.
 *
 * @param {Object} [options]
 * @param {Object} [options.env] - Environment (defaults to process.env)
 * @param {string} [options.homeDir] - Home dir (injectable for tests)
 * @param {Function} [options.existsSync] - Path probe, sync or async (injectable for tests)
 * @param {Object} [options.logger] - Logger with .log/.warn (defaults to console)
 * @param {Function} [options.repair] - repairGitIdentity-style probe (injectable for tests)
 * @returns {Promise<{present: boolean, repaired: boolean, warnings: string[]}>}
 */
export async function ensureHostGitIdentityForIsolation(options = {}) {
  const { env = process.env, homeDir = os.homedir(), existsSync: exists = pathExists, logger = console, repair = null } = options;
  const info = typeof logger.log === 'function' ? logger.log.bind(logger) : () => {};
  const warn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : info;
  const result = { present: false, repaired: false, warnings: [] };
  const probe = () => hostHasMountableGitIdentity({ env, homeDir, existsSync: exists });
  const unavailable = error => {
    const code = /^E[A-Z0-9_]{1,24}$/.test(error?.code) ? error.code : 'unknown';
    const message = `Cannot verify the host Git configuration (${code}). Check the selected configuration and its permissions before retrying.`;
    result.warnings.push(message);
    warn('⚠️ ' + message);
    return result;
  };
  let present;
  try {
    present = await probe();
  } catch (error) {
    return unavailable(error);
  }
  if (present) {
    result.present = true;
    info('✅ Host Git config is available to Docker-isolated tasks.');
    return result;
  }
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    const message = 'GIT_CONFIG_GLOBAL selects an empty or missing configuration. Automatic identity repair is disabled for this explicit selection.';
    result.warnings.push(message);
    warn('⚠️ ' + message);
    return result;
  }
  // No mountable identity. Try to derive one from the authenticated gh account
  // so the next isolated task does not fail with "Git identity not configured".
  const repairFn =
    repair ||
    (async () => {
      const gitLib = await import('../../git/index.mjs');
      return gitLib.repairGitIdentity();
    });
  let repairOutcome;
  try {
    repairOutcome = await repairFn();
    if (repairOutcome?.success === true && !repairOutcome.error && repairOutcome.ok !== false) present = await probe();
  } catch (error) {
    return unavailable(error);
  }
  if (present) {
    result.present = true;
    result.repaired = true;
    info('✅ Derived the host Git identity from the authenticated gh account for Docker-isolated tasks.');
    return result;
  }
  result.warnings.push(`No host Git config is available to Docker-isolated containers. An isolated 'solve' task may fail with "Git identity not configured". ` + `Configure an identity on the bot host with 'gh-setup-git-identity' or 'git config --global user.name/.email', or pass '--auto-gh-configuration-repair' to solve.` + (repairOutcome?.error ? ` Auto-repair did not confirm a valid configuration.` : ''));
  for (const w of result.warnings) warn(`⚠️ ${w}`);
  return result;
}
