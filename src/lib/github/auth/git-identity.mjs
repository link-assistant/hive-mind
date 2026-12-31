import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { completeGitOutput } from '../../git/verified-output.mjs';

/**
 * Attempts to repair git identity using gh-setup-git-identity --repair
 * This function requires gh-setup-git-identity to be installed.
 *
 * @param {function} execFunc - The exec function to use (for testing)
 * @param {function} checkGitIdentity - Validate the resulting git configuration
 * @returns {Promise<{success: boolean, error: string|null}>}
 */
export const repairGitHubIdentity = async (execFunc, checkGitIdentity) => {
  const result = {
    success: false,
    error: null,
  };

  const execute = async (command, options) => {
    const outcome = await execFunc(command, { ...options, timeout: 60000 });
    if (!completeGitOutput({ code: 0, ...outcome })) throw Object.assign(new Error('Incomplete command result'), { stdout: outcome?.stdout, stderr: outcome?.stderr });
    return outcome;
  };
  const describe = error => sanitizeTerminalText(String(error?.message ?? 'unknown command error'));
  try {
    // First check if gh-setup-git-identity is installed
    try {
      await execute('which gh-setup-git-identity', {
        encoding: 'utf8',
      });
    } catch (error) {
      if (error?.code && ![1, 127, 'ENOENT'].includes(error.code)) {
        result.error = 'Could not check for gh-setup-git-identity. Check executable permissions.';
        return result;
      }
      result.error = 'gh-setup-git-identity is not installed. Please install it first or fix git identity manually.';
      return result;
    }

    const options = { encoding: 'utf8', env: process.env };
    const isBusyConfig = ({ stdout, stderr, message }) => /\b(?:device or )?resource busy\b/iu.test([stdout, stderr, message].join('\n'));
    const mountError = 'Git could not replace its global config because the file is busy. If it is a single-file bind mount, mount the containing directory and set GIT_CONFIG_GLOBAL to the file inside it.';
    let repair;
    try {
      repair = await execute('gh-setup-git-identity --repair', options);
    } catch (error) {
      result.error = isBusyConfig(error) ? mountError : `Failed to repair git identity: ${describe(error)}`;
      return result;
    }

    // Check if the repair was successful by validating git identity
    const identityCheck = await checkGitIdentity(execFunc);
    if (identityCheck?.isValid !== true || identityCheck.error) {
      result.error = isBusyConfig(repair) ? mountError : `Repair command completed but identity is still invalid: ${sanitizeTerminalText(String(identityCheck?.error ?? 'unconfirmed'))}`;
      return result;
    }
    try {
      await execute('gh-setup-git-identity --verify', options);
      result.success = true;
    } catch (error) {
      result.error = isBusyConfig(error) ? mountError : `Git identity verification failed after repair: ${describe(error)}`;
    }
  } catch (error) {
    result.error = `Failed to repair git identity: ${describe(error)}`;
  }

  return result;
};
