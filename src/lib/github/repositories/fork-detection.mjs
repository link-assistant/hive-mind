#!/usr/bin/env node
import { completeGitOutput } from '../../git/verified-output.mjs';
import { repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { repositoryWriteAccess } from './write-access.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

/**
 * Fork-detection helpers for solve.mjs
 *
 * Extracted from solve.mjs to keep the file under the 1500-line CI limit.
 * - handleAutoForkOption: implements the --auto-fork detection branch.
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;
const { $: rawDollar } = await use('command-stream');
const { wrapDollarWithGhRetry } = await import('../rate-limit.mjs');
const $ = wrapDollarWithGhRetry(rawDollar);

const lib = await import('../../../lib.mjs');
const { ghCmdRetry } = lib;
const githubLib = await import('../index.mjs');

/**
 * Probe whether the repository allows forking via the GitHub API
 * (`allow_forking` is true for repos that can be forked by users with read
 * access — including private repositories). Returns `null` when the
 * attribute could not be determined so callers can decide a safe default.
 *
 * Kept here (instead of lib/github/index.mjs) because it's only used by the
 * auto-fork branch and the existing `detectRepositoryVisibility` already
 * makes a separate API call; this avoids reshuffling shared helpers.
 *
 * Issue #1795: a private repository with read-only access can still be
 * forked when `allow_forking` is true, so failing early was overly
 * conservative.
 */
async function detectAllowForking(owner, repo, run) {
  const result = await ghCmdRetry(() => quietProbe(run, { signal: AbortSignal.timeout(60000) })`gh api repos/${owner}/${repo} --jq .allow_forking`, { retryTruncatedReply: true, label: `allow_forking ${owner}/${repo}` });
  if (!completeGitOutput(result)) return null;
  const raw = result.stdout.toString().trim();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function describeRepoPermissionLevel(permissions) {
  if (permissions.admin === true) return 'Admin';
  if (permissions.maintain === true) return 'Maintain';
  if (permissions.push === true) return 'Write';
  if (permissions.triage === true) return 'Triage';
  if (permissions.pull === true) return 'Read';
  return 'No confirmed repository access';
}

/**
 * Handle the --auto-fork option: when the user lacks write access, attempt
 * to enable fork mode (including for private repositories where
 * `allow_forking` is true). Only fail when forking is also unavailable.
 *
 * Mutates argv.fork in place when fork mode is enabled.
 *
 * @param {object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {object} params.argv - CLI arguments (mutated: argv.fork may be set)
 * @param {(code: number, reason?: string) => Promise<void>} params.safeExit
 */
export async function handleAutoForkOption({ owner, repo, argv, safeExit, log = lib.log, run = $, detectRepositoryVisibility = githubLib.detectRepositoryVisibility }) {
  if (!argv.autoFork || argv.fork) return;

  await log('🔍 Checking repository access for auto-fork...');
  const permResult = await ghCmdRetry(() => quietProbe(run, { signal: AbortSignal.timeout(60000) })`gh api repos/${owner}/${repo} --jq .permissions`, { retryTruncatedReply: true, label: 'auto-fork perms' });

  if (completeGitOutput(permResult)) {
    let record;
    try {
      record = JSON.parse(permResult.stdout.toString());
    } catch {
      return safeExit(1, 'Auto-fork failed - unreadable permission response');
    }
    if (record != null && (typeof record !== 'object' || Array.isArray(record) || record.error != null || record.errors != null)) return safeExit(1, 'Auto-fork failed - invalid permission response');
    const permissions = record && Object.fromEntries(['admin', 'maintain', 'push', 'triage', 'pull'].filter(role => typeof record[role] === 'boolean').map(role => [role, record[role]]));
    const hasWriteAccess = repositoryWriteAccess(permissions);
    if (hasWriteAccess === null) {
      await log('ℹ️ Auto-fork: User roles do not establish token write access; attempting direct repository access');
      return;
    }

    if (!hasWriteAccess) {
      const { isPublic, visibility } = await detectRepositoryVisibility(owner, repo);

      if (!visibility) return safeExit(1, 'Auto-fork failed - cannot verify repository visibility');
      if (!isPublic) {
        // Issue #1795: read access to a private repo is enough to fork it
        // when the upstream allows forking. Probe `allow_forking` before
        // bailing out so users with limited (read-only) access can still
        // proceed via their own fork.
        const allowForking = await detectAllowForking(owner, repo, run);
        if (allowForking === false) {
          const permissionLevel = describeRepoPermissionLevel(permissions);

          await log('');
          await log("❌ --auto-fork failed: Repository is private, you don't have write access, and forking is disabled", { level: 'error' });
          await log('');
          await log('   🔍 What happened:', { level: 'error' });
          await log(`      Repository ${owner}/${repo} is private`, { level: 'error' });
          await log(`      Your detected GitHub repository access level is ${permissionLevel}`, { level: 'error' });
          await log(`      API permissions: ${JSON.stringify(permissions)}`, { level: 'error' });
          await log('      Direct branch mode requires push/write access, but permissions.push is false', { level: 'error' });
          await log("      Fork mode is also unavailable because the repository owner disabled private forking ('allow_forking' is false)", {
            level: 'error',
          });
          await log('');
          await log('   💡 Solution:', { level: 'error' });
          await log('      • To let Hive Mind work directly in this repository:', { level: 'error' });
          await log(`        Ask an owner/admin to open ${hostingRepositoryUrl(owner, repo)}/settings/access`, { level: 'error' });
          await log('        Then add this GitHub account or its team with the Write role (Maintain/Admin also works)', { level: 'error' });
          await log('      • To let Hive Mind work through a fork instead:', { level: 'error' });
          await log(`        Ask an owner/admin to open ${hostingRepositoryUrl(owner, repo)}/settings`, { level: 'error' });
          await log('        Then enable Settings -> General -> Features -> Allow forking', { level: 'error' });
          await log('        For organization-owned private repositories, the organization must also allow private repository forks', {
            level: 'error',
          });
          await log('');
          await safeExit(1, 'Auto-fork failed - private repository without access and forking is disabled');
          return;
        }

        if (allowForking === true) {
          await log('✅ Auto-fork: Read-only access to private repository, enabling fork mode (allow_forking=true)');
        } else {
          await log("✅ Auto-fork: Read-only access to private repository, attempting fork mode (allow_forking couldn't be confirmed)");
          await log("   ⚠️  Could not determine 'allow_forking' for the private repository; letting gh repo fork report the exact result", {
            verbose: true,
            level: 'warning',
          });
        }

        argv.fork = true;
        return;
      }

      await log('✅ Auto-fork: No write access detected, enabling fork mode');
      argv.fork = true;
    } else {
      const { isPublic, visibility } = await detectRepositoryVisibility(owner, repo);
      if (!visibility) return log('Auto-fork: Write access detected. Repository visibility is unknown.');
      await log(`✅ Auto-fork: Write access detected to ${isPublic ? 'public' : 'private'} repository, working directly on repository`);
    }
  } else {
    const { isPublic, visibility } = await detectRepositoryVisibility(owner, repo);

    if (!visibility) return safeExit(1, 'Auto-fork failed - cannot verify repository visibility or permissions');
    if (!isPublic) {
      await log('');
      await log('❌ --auto-fork failed: Could not verify permissions for private repository', { level: 'error' });
      await log('');
      await log('   🔍 What happened:', { level: 'error' });
      await log(`      Repository ${owner}/${repo} is private`, { level: 'error' });
      await log('      Could not check your permissions to this repository', { level: 'error' });
      await log('');
      await log('   💡 Solutions:', { level: 'error' });
      await log('      • Check your GitHub CLI authentication: gh auth status', { level: 'error' });
      await log("      • Request collaborator access if you don't have it yet", { level: 'error' });
      await log(`        ${hostingRepositoryUrl(owner, repo)}/settings/access`, { level: 'error' });
      await log('');
      await safeExit(1, 'Auto-fork failed - cannot verify private repository permissions');
      return;
    }

    await log('⚠️  Auto-fork: Could not check permissions, enabling fork mode for public repository');
    argv.fork = true;
  }
}

export default { handleAutoForkOption };
