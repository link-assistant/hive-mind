#!/usr/bin/env node

import { exec } from 'child_process';

import { completeGitOutput } from './verified-output.mjs';
import { repairGitHubIdentity } from '../github/auth/git-identity.mjs';
import { quietProbe } from '../runtime/quiet-probe.mjs'; // issue #2130: keep read-only probe payloads out of the attached log
import { promisify } from 'util';

const execAsync = promisify(exec);

// promisified exec rejects nonzero exits and omits code on success. Injected
// runners can instead resolve a failed or incomplete result.
async function readGit(execFunc, command) {
  const result = await execFunc(command, { encoding: 'utf8', env: process.env, timeout: 15000 });
  if (!completeGitOutput({ code: 0, ...result })) throw new Error('Incomplete Git read');
  return result;
}

// Git-related library functions for hive-mind project

// Helper function to check if we're in a git repository
export const isGitRepository = async (execFunc = execAsync) => {
  try {
    await readGit(execFunc, 'git rev-parse --git-dir');
    return true;
  } catch {
    return false;
  }
};

// Helper function to get git tag for current HEAD
export const getGitTag = async (execFunc = execAsync) => {
  try {
    const { stdout } = await readGit(execFunc, 'git describe --exact-match --tags HEAD');
    return stdout.trim();
  } catch {
    return null;
  }
};

// Helper function to get latest git tag
export const getLatestGitTag = async (execFunc = execAsync) => {
  try {
    const { stdout } = await readGit(execFunc, 'git describe --tags --abbrev=0');
    return stdout.trim().replace(/^v/, '');
  } catch {
    return null;
  }
};

// Helper function to get short commit SHA
export const getCommitSha = async (execFunc = execAsync) => {
  try {
    const { stdout } = await readGit(execFunc, 'git rev-parse --short HEAD');
    return stdout.trim();
  } catch {
    return null;
  }
};

// Helper function to get version string based on git state
export const getGitVersion = async (execFunc = execAsync, currentVersion) => {
  // First check if we're in a git repository
  if (!(await isGitRepository(execFunc))) {
    return currentVersion;
  }

  // Check if this is a release version (has a git tag)
  const gitTag = await getGitTag(execFunc);
  if (gitTag) {
    // It's a tagged release, use the version from package.json
    return currentVersion;
  }

  // Not a tagged release, get the latest tag and commit SHA
  const latestTag = await getLatestGitTag(execFunc);
  const commitSha = await getCommitSha(execFunc);

  if (latestTag && commitSha) {
    return `${latestTag}.${commitSha}`;
  }

  // Fallback to package.json version if git commands fail
  return currentVersion;
};

// Helper function for async git operations with zx
//
// Issue #2130: every probe below is quiet. They answer questions the caller
// asks about its own checkout ("is this a git repo?", "what is HEAD?"), and
// their bare answers - a `.git` path, a tag, a short SHA - were mirrored into
// the log attached to the pull request with nothing to explain them. The
// version this function computes is logged in words by the caller.
export const getGitVersionAsync = async ($, currentVersion) => {
  const probe = quietProbe($, { signal: AbortSignal.timeout(15000) });
  // First check if we're in a git repository to avoid "fatal: not a git repository" errors
  // Redirect stderr to /dev/null at shell level to prevent error messages from appearing
  try {
    const gitCheckResult = await probe`git rev-parse --git-dir 2>/dev/null`;
    const output = gitCheckResult.stdout.toString().trim();
    if (!output || !completeGitOutput(gitCheckResult)) {
      // Not in a git repository, use package.json version
      return currentVersion;
    }
  } catch {
    // Not in a git repository, use package.json version
    return currentVersion;
  }

  // We're in a git repo, proceed with version detection
  // Check if this is a release version (has a git tag)
  // Redirect stderr to /dev/null at shell level to prevent error messages from appearing
  try {
    const gitTagResult = await probe`git describe --exact-match --tags HEAD 2>/dev/null`;
    if (completeGitOutput(gitTagResult) && gitTagResult.stdout.toString().trim()) {
      // It's a tagged release, use the version from package.json
      return currentVersion;
    }
  } catch {
    // Ignore error - will try next method
  }

  // Not a tagged release, get the latest tag and commit SHA
  // Redirect stderr to /dev/null at shell level to prevent error messages from appearing
  try {
    const latestTagResult = await probe`git describe --tags --abbrev=0 2>/dev/null`;
    const commitShaResult = await probe`git rev-parse --short HEAD 2>/dev/null`;

    const latestTag = latestTagResult.stdout.toString().trim().replace(/^v/, '');
    const commitSha = commitShaResult.stdout.toString().trim();

    if (latestTag && commitSha && completeGitOutput(latestTagResult) && completeGitOutput(commitShaResult)) {
      return `${latestTag}.${commitSha}`;
    }
  } catch {
    // Ignore error - will use fallback
  }

  // Fallback to package.json version if git commands fail
  return currentVersion;
};

/**
 * Validates git user identity configuration
 * Returns an object with validation status and identity info
 *
 * Git commits require both user.name and user.email to be set.
 * This function checks both global (~/.gitconfig) and local (.git/config) configurations.
 *
 * See: https://git-scm.com/book/en/v2/Getting-Started-First-Time-Git-Setup
 * Related error: "fatal: empty ident name (for <>) not allowed"
 *
 * @param {function} execFunc - The exec function to use (for testing)
 * @returns {Promise<{isValid: boolean, name: string|null, email: string|null, scope: string|null, error: string|null, unavailable?: boolean}>}
 */
export const checkGitIdentity = async (execFunc = execAsync) => {
  const result = {
    isValid: false,
    name: null,
    email: null,
    scope: null, // 'global', 'local', or 'none'
    error: null,
  };

  try {
    const unreadable = [];
    const missingKey = error => error?.code === 1 && !error.stderr && !error.signal && !error.killed;
    // Check for user.name
    try {
      const { stdout: nameStdout } = await readGit(execFunc, 'git config user.name');
      result.name = nameStdout.trim() || null;
    } catch (error) {
      if (!missingKey(error)) unreadable.push('user.name');
      result.name = null;
    }

    // Check for user.email
    try {
      const { stdout: emailStdout } = await readGit(execFunc, 'git config user.email');
      result.email = emailStdout.trim() || null;
    } catch (error) {
      if (!missingKey(error)) unreadable.push('user.email');
      result.email = null;
    }

    // Determine scope (check if local config exists)
    if (result.name || result.email) {
      try {
        const { stdout: scopeStdout } = await readGit(execFunc, 'git config --show-origin user.name');
        // Output format: "file:/path/to/config\tvalue"
        if (scopeStdout.includes('.git/config')) {
          result.scope = 'local';
        } else if (scopeStdout.includes('.gitconfig') || scopeStdout.includes('/etc/gitconfig')) {
          result.scope = 'global';
        } else {
          result.scope = 'global';
        }
      } catch {
        result.scope = 'none';
      }
    } else {
      result.scope = 'none';
    }

    if (unreadable.length) {
      result.unavailable = true;
      result.error = 'Could not read Git identity (' + unreadable.join(' and ') + '). Check access to Git configuration before repair.';
      return result;
    }
    // Both name and email must be non-empty for valid git identity
    // Empty string is also invalid (git rejects it)
    result.isValid = !!(result.name && result.name.length > 0 && result.email && result.email.length > 0);

    if (!result.isValid) {
      const missing = [];
      if (!result.name || result.name.length === 0) missing.push('user.name');
      if (!result.email || result.email.length === 0) missing.push('user.email');
      result.error = `Git identity incomplete: missing ${missing.join(' and ')}`;
    }
  } catch {
    result.unavailable = true;
    result.error = 'Could not read Git identity. Check access to Git configuration before repair.';
  }

  return result;
};

/**
 * Validates git user identity and returns detailed error message if invalid
 * Uses zx's $ for async execution
 *
 * @param {function} $ - The zx $ function
 * @param {object} options - Options object
 * @param {function} options.log - Log function for output
 * @returns {Promise<boolean>} - True if identity is valid, false otherwise
 */
export const validateGitIdentity = async ($, options = {}) => {
  const probe = quietProbe($, { signal: AbortSignal.timeout(15000) });
  const { log = console.log } = options;

  // Check user.name
  let userName;
  try {
    const nameResult = await probe`git config user.name 2>/dev/null`;
    userName = completeGitOutput(nameResult) ? nameResult.stdout.toString().trim() || null : null;
  } catch {
    userName = null;
  }

  // Check user.email
  let userEmail;
  try {
    const emailResult = await probe`git config user.email 2>/dev/null`;
    userEmail = completeGitOutput(emailResult) ? emailResult.stdout.toString().trim() || null : null;
  } catch {
    userEmail = null;
  }

  // Both must be set and non-empty
  const isValid = !!(userName && userName.length > 0 && userEmail && userEmail.length > 0);

  if (!isValid) {
    const missing = [];
    if (!userName || userName.length === 0) missing.push('user.name');
    if (!userEmail || userEmail.length === 0) missing.push('user.email');

    await log('');
    await log('❌ Git identity not configured', { level: 'error' });
    await log('');
    await log('   Git commits require both user.name and user.email to be set.');
    await log(`   Missing: ${missing.join(' and ')}`);
    await log('');
    await log('   Current configuration:');
    await log(`     user.name:  ${userName ? '(configured)' : '(not set)'}`);
    await log(`     user.email: ${userEmail ? '(configured)' : '(not set)'}`);
    await log('');
    await log('   🔧 How to fix:');
    await log('');
    await log('   Option 1: Use GitHub CLI to set identity from your account');
    await log('     gh-setup-git-identity');
    await log('');
    await log('   Option 2: Set identity manually');
    await log('     git config --global user.name "Your Name"');
    await log('     git config --global user.email "you@example.com"');
    await log('');
    await log('   Related error: "fatal: empty ident name (for <>) not allowed"');
    await log('');
    return false;
  }

  return true;
};

export const repairGitIdentity = (execFunc = execAsync) => repairGitHubIdentity(execFunc, checkGitIdentity);

// Export all functions as default as well
export default {
  isGitRepository,
  getGitTag,
  getLatestGitTag,
  getCommitSha,
  getGitVersion,
  getGitVersionAsync,
  checkGitIdentity,
  validateGitIdentity,
  repairGitIdentity,
};
