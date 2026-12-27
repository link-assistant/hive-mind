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

  try {
    // First check if gh-setup-git-identity is installed
    try {
      await execFunc('which gh-setup-git-identity', {
        encoding: 'utf8',
      });
    } catch {
      result.error = 'gh-setup-git-identity is not installed. Please install it first or fix git identity manually.';
      return result;
    }

    const options = { encoding: 'utf8', env: process.env };
    const isBusyConfig = ({ stdout, stderr, message }) => /\b(?:device or )?resource busy\b/iu.test([stdout, stderr, message].join('\n'));
    const mountError = 'Git could not replace its global config because the file is busy. If it is a single-file bind mount, mount the containing directory and set GIT_CONFIG_GLOBAL to the file inside it.';
    let repair;
    try {
      repair = await execFunc('gh-setup-git-identity --repair', options);
    } catch (error) {
      result.error = isBusyConfig(error) ? mountError : `Failed to repair git identity: ${error.message}`;
      return result;
    }

    // Check if the repair was successful by validating git identity
    const identityCheck = await checkGitIdentity(execFunc);
    if (!identityCheck.isValid) {
      result.error = isBusyConfig(repair) ? mountError : `Repair command completed but identity is still invalid: ${identityCheck.error}`;
      return result;
    }
    try {
      await execFunc('gh-setup-git-identity --verify', options);
      result.success = true;
    } catch (error) {
      result.error = isBusyConfig(error) ? mountError : `Git identity verification failed after repair: ${error.message}`;
    }
  } catch (error) {
    result.error = `Failed to repair git identity: ${error.message}`;
  }

  return result;
};
