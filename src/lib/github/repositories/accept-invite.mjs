import { currentHost } from '../../git-hosting/context.mjs';
/**
 * Auto-accept GitHub invitation for a specific repository/organization.
 *
 * Unlike the /accept_invites Telegram command (which accepts ALL pending invitations),
 * this module only accepts the invitation for the specific repository or organization
 * that is being solved. This is safer and more targeted.
 *
 * Issue #1536: Added retry with exponential backoff for transient network errors
 * (TLS handshake timeout, unexpected EOF, connection reset, etc.)
 *
 * @see https://docs.github.com/en/rest/collaborators/invitations
 * @see https://docs.github.com/en/rest/orgs/members
 * @see https://github.com/link-assistant/hive-mind/issues/1373
 * @see https://github.com/link-assistant/hive-mind/issues/1536
 */

import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { isInstallationToken } from './write-access.mjs';

const execRaw = promisify(execCallback);
// Issue #1726: rate-limit safe gh wrapper.
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts) =>
  ghWithRateLimitRetry(() => runShell(execRaw, cmd, { timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

// Import retry utility (issue #1536)
const lib = await import('../../../lib.mjs');
const { ghRetry } = lib;

/**
 * Accepts pending GitHub repository or organization invitation for a specific target.
 *
 * Checks for a pending repository invitation matching `owner/repo` and/or a pending
 * organization membership for `owner`. Accepts only the matching invitation(s).
 *
 * @param {string} owner - Repository owner (user or organization login)
 * @param {string} repo - Repository name
 * @param {Function} log - Logging function
 * @param {boolean} verbose - Whether verbose logging is enabled
 * @param {object} [deps] - Injectable dependencies (tests).
 * @param {Function} [deps.run] - Runs a gh command line and resolves `{ stdout }`.
 * @param {boolean} [deps.installationToken] - Whether the GitHub token is an installation token.
 * @returns {Promise<{acceptedRepo: boolean, acceptedOrg: boolean, skipped?: boolean, unchecked?: string[]}>} Result of acceptance attempts
 */
export async function autoAcceptInviteForRepo(owner, repo, log, verbose, { run = exec, installationToken = isInstallationToken() } = {}) {
  if (currentHost().name !== 'github') return { accepted: false };
  const result = { acceptedRepo: false, acceptedOrg: false, unchecked: [] };
  const fullName = `${owner}/${repo}`;

  // Issue #4221: a GitHub App installation token (the Actions GITHUB_TOKEN) is
  // not a user, so /user/repository_invitations and /user/memberships/orgs
  // answer 403. The check used to swallow that with `|| echo "[]"`, fail to
  // parse the error body followed by "[]", and then report "No pending
  // invitation found" although nothing had been checked.
  if (installationToken) {
    await log(`ℹ️  --auto-accept-invite: skipped, the GitHub token is an installation token, which has no user invitations to accept`);
    return { ...result, skipped: true };
  }

  await log(`🔍 --auto-accept-invite: Checking for pending invitation to ${fullName}...`);
  // `--slurp` wraps every page in one array, so more than one page still parses.
  const listAll = async (path, label) => {
    const { stdout } = await ghRetry(() => run(`gh api ${path} --paginate --slurp`), { label });
    return JSON.parse(stdout.trim() || '[]').flat();
  };

  // Check for pending repository invitation
  try {
    const repoInvitations = await listAll('/user/repository_invitations', 'fetch repo invitations');
    verbose && (await log(`   Found ${repoInvitations.length} total pending repo invitation(s)`, { verbose: true }));

    const matchingInv = repoInvitations.find(inv => inv.repository?.full_name?.toLowerCase() === fullName.toLowerCase());

    if (matchingInv) {
      try {
        await ghRetry(() => run(`gh api -X PATCH /user/repository_invitations/${matchingInv.id}`), { label: `accept repo invitation for ${fullName}` });
        await log(`✅ --auto-accept-invite: Accepted repository invitation for ${fullName}`);
        result.acceptedRepo = true;
      } catch (e) {
        await log(`⚠️  --auto-accept-invite: Failed to accept repository invitation for ${fullName}: ${e.message}`, { level: 'warning' });
      }
    } else {
      verbose && (await log(`   No pending repository invitation found for ${fullName}`, { verbose: true }));
    }
  } catch (e) {
    result.unchecked.push('repository invitations');
    verbose && (await log(`   Could not fetch repository invitations: ${e.message}`, { verbose: true }));
  }

  // Check for pending organization membership
  try {
    const orgMemberships = await listAll('/user/memberships/orgs', 'fetch org memberships');
    const pendingOrgs = orgMemberships.filter(m => m.state === 'pending');
    verbose && (await log(`   Found ${pendingOrgs.length} total pending org invitation(s)`, { verbose: true }));

    const matchingOrg = pendingOrgs.find(m => m.organization?.login?.toLowerCase() === owner.toLowerCase());

    if (matchingOrg) {
      const orgName = matchingOrg.organization.login;
      try {
        await ghRetry(() => run(`gh api -X PATCH /user/memberships/orgs/${orgName} -f state=active`), { label: `accept org invitation for ${orgName}` });
        await log(`✅ --auto-accept-invite: Accepted organization invitation for ${orgName}`);
        result.acceptedOrg = true;
      } catch (e) {
        await log(`⚠️  --auto-accept-invite: Failed to accept organization invitation for ${orgName}: ${e.message}`, { level: 'warning' });
      }
    } else {
      verbose && (await log(`   No pending organization invitation found for ${owner}`, { verbose: true }));
    }
  } catch (e) {
    result.unchecked.push('organization memberships');
    verbose && (await log(`   Could not fetch organization memberships: ${e.message}`, { verbose: true }));
  }

  if (result.acceptedRepo || result.acceptedOrg) return result;
  if (result.unchecked.length === 2) {
    await log(`⚠️  --auto-accept-invite: Could not list ${result.unchecked.join(' or ')}, so pending invitations for ${fullName} were not checked${verbose ? '' : ' (--verbose shows why)'}`, { level: 'warning' });
  } else if (result.unchecked.length === 1) {
    await log(`ℹ️  --auto-accept-invite: No pending invitation found for ${fullName} or organization ${owner}; ${result.unchecked[0]} could not be listed${verbose ? '' : ' (--verbose shows why)'}`);
  } else {
    await log(`ℹ️  --auto-accept-invite: No pending invitation found for ${fullName} or organization ${owner}`);
  }

  return result;
}
