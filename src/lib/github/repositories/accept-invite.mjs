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

import { acceptInvitation, listInvitations } from '../auth/invitations.mjs';
import { networkFailure } from '../../network/policy.mjs';
import { isInstallationToken } from './write-access.mjs';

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
export async function autoAcceptInviteForRepo(owner, repo, log, verbose, { run, installationToken = isInstallationToken() } = {}) {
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
  // Preserve the injectable command-line test runner. Production uses the
  // argument-vector runner with bounded reads and single-attempt writes.
  const invoke = run ? (args, options) => run(['gh', ...args].join(' '), options) : undefined;
  let found = false;
  for (const kind of ['repository', 'organization']) {
    const repoInvite = kind === 'repository';
    const label = repoInvite ? 'repository invitations' : 'organization memberships';
    const target = repoInvite ? fullName : owner;
    let rows;
    try {
      rows = await listInvitations(kind, invoke);
    } catch (error) {
      result.unchecked.push(label);
      await log(`⚠️  --auto-accept-invite: Could not list ${label} (${networkFailure(error).code}). Pending invitations were not checked for ${target}.`, { level: 'warning' });
      continue;
    }
    if (verbose) await log(`   Found ${rows.length} pending ${kind} invitation(s)`, { verbose: true });
    const item = rows.find(row => (repoInvite ? row.repository.full_name : row.organization.login).toLowerCase() === target.toLowerCase());
    if (!item) continue;
    found = true;
    try {
      await acceptInvitation(kind, item, invoke);
    } catch (error) {
      await log(`⚠️  --auto-accept-invite: ${kind} invitation for ${target}: ${error.message}`, { level: 'warning' });
      continue;
    }
    if (repoInvite) result.acceptedRepo = true;
    else result.acceptedOrg = true;
    await log(`✅ --auto-accept-invite: Accepted ${kind} invitation for ${target}`);
  }
  if (!found && !result.unchecked.length) await log(`ℹ️  --auto-accept-invite: No pending invitation found for ${fullName} or organization ${owner}`);
  return result;
}
