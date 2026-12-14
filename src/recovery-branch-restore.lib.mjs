#!/usr/bin/env node

// Issue #4079: a failed run preserves its uncommitted work on `recovery/<branch>` (issue #2315),
// but the next `solve` of the same pull request starts from a fresh clone of the PR branch and
// never looked there, so the work was lost unless an operator noticed the branch. On a continue
// run this module finds that branch and:
//
// - applies its changes to the working tree (uncommitted, for the session to review and commit)
//   when the PR branch is still at the commit the work was preserved from;
// - retires the recovery ref when the remote PR branch already contains those changes;
// - otherwise (the PR branch moved on and the changes no longer apply cleanly) tells the session
//   where the work is, so it can bring over what is still needed.
//
// Like critical-error-commit.lib.mjs this receives `$` and `log` and never throws.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recoveryBranchFor } from './critical-error-commit.lib.mjs';

const RESTORE_TIMEOUT_MS = 2 * 60_000;
const RECENT_REVISIONS_LIMIT = 24;
const objectId = /^[0-9a-f]{40,64}$/;
const text = result => result?.stdout?.toString().trim() || '';
const commandError = result => result?.stderr?.toString().trim() || text(result);

async function findPublishedRecovery({ git, indexGit, tip, parent, commit, patch, files }) {
  if ((await git`git merge-base --is-ancestor ${commit} ${tip}`).code === 0) return commit;
  const includesPatch = async revision => (await indexGit`git read-tree ${revision}`).code === 0 && (await indexGit`git apply --cached --check --reverse ${patch}`).code === 0;
  if (await includesPatch(tip)) return tip;

  // A later commit may have edited code that was restored in an earlier commit.
  // Only inspect revisions descended from the point the saved work began.
  if ((await git`git merge-base --is-ancestor ${parent} ${tip}`).code !== 0) return null;
  const recent = await git`git --literal-pathspecs log --ancestry-path --full-history --format=%H -n ${RECENT_REVISIONS_LIMIT} ${`${parent}..${tip}`} -- ${files}`;
  for (const revision of text(recent).split('\n')) {
    if (revision !== tip && objectId.test(revision) && (await includesPatch(revision))) return revision;
  }
  return null;
}

/**
 * @param {Object} params
 * @param {string} params.tempDir - the clone, checked out on the PR branch
 * @param {string} params.branchName - the PR branch
 * @param {Function} params.$ - command-stream style `$`
 * @param {Function} params.log
 * @param {string} [params.remote='origin'] - the remote the recovery branch was pushed to
 * @returns {Promise<{status: 'none'|'applied'|'already-applied'|'not-applied'|'error', recoveryBranch?: string, commit?: string, files?: string[], feedbackLines: string[]}>}
 */
export const restoreRecoveryBranchWork = async ({ tempDir, branchName, $, log, remote = 'origin' }) => {
  if (!tempDir || !branchName || typeof $ !== 'function') return { status: 'none', feedbackLines: [] };
  // One bound for the whole check: a hung fetch must not hold the run (the work stays on the branch).
  const gitOptions = { cwd: tempDir, signal: AbortSignal.timeout(RESTORE_TIMEOUT_MS), mirror: false };
  const git = $(gitOptions);
  const recoveryBranch = recoveryBranchFor(branchName);
  const recoveryRef = `refs/heads/${recoveryBranch}`;
  const pullRef = `refs/heads/${branchName}`;
  let patchDir = null;
  try {
    const listing = await git`git ls-remote --heads ${remote} ${pullRef} ${recoveryRef}`;
    if (listing.code !== 0) throw new Error(`git ls-remote ${remote} failed: ${commandError(listing)}`);
    const refs = new Map(
      text(listing)
        .split('\n')
        .map(line => {
          const [oid, ref] = line.split('\t');
          return [ref, oid];
        })
    );
    const commit = refs.get(recoveryRef);
    const tip = refs.get(pullRef);
    if (!objectId.test(commit || '')) return { status: 'none', recoveryBranch, feedbackLines: [] };
    await log(`\n🛟 Found work preserved by a previous run on ${recoveryBranch} (${commit.slice(0, 8)})`);
    const fetched = await git`git fetch --no-tags ${remote} ${`+${recoveryRef}:refs/remotes/${remote}/${recoveryBranch}`}`;
    if (fetched.code !== 0) throw new Error(`git fetch ${recoveryBranch} failed: ${commandError(fetched)}`);
    if (text(await git`git rev-parse ${`refs/remotes/${remote}/${recoveryBranch}`}`) !== commit) throw new Error('The recovery branch changed during fetch. Its new work was kept.');
    const parent = text(await git`git rev-parse ${`${commit}^`}`);
    const head = text(await git`git rev-parse HEAD`);
    const changed = await git`git diff --name-only -z ${parent} ${commit}`;
    const files = changed.stdout.toString().split('\0').filter(Boolean);
    patchDir = await mkdtemp(join(tmpdir(), 'hive-mind-recovery-'));
    const patch = join(patchDir, 'recovery.patch');
    const diff = await git`git diff --no-ext-diff --binary --full-index ${parent} ${commit} --output=${patch}`;
    if (diff.code !== 0) throw new Error(`git diff of ${recoveryBranch} failed: ${commandError(diff)}`);
    const where = `\`${recoveryBranch}\` (commit ${commit.slice(0, 8)}, ${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''})`;

    if (objectId.test(tip || '')) {
      // Check the published tree in a private index. Identical local edits
      // (even in a commit) are insufficient to discard the remote backup.
      const available = (await git`git cat-file -e ${`${tip}^{commit}`}`).code === 0 || (await git`git fetch --no-tags ${remote} ${pullRef}`).code === 0;
      const indexGit = $({ ...gitOptions, env: { ...process.env, GIT_INDEX_FILE: join(patchDir, 'index') } });
      const published = available ? await findPublishedRecovery({ git, indexGit, tip, parent, commit, patch, files }) : null;
      if (published) {
        const latest = await git`git ls-remote --heads ${remote} ${pullRef}`;
        const unchanged = latest.code === 0 && text(latest) === `${tip}\t${pullRef}`;
        const removed = unchanged && (await git`git push --force-with-lease=${`${recoveryRef}:${commit}`} ${remote} ${`:${recoveryRef}`}`).code === 0;
        await log(`   ✅ Preserved work is in the published pull request history (${published.slice(0, 8)}). ${removed ? 'Removed the stale recovery branch.' : 'The recovery branch was kept because deletion could not be confirmed.'}`);
        return { status: 'already-applied', recoveryBranch, commit, files, feedbackLines: [] };
      }
    }
    if (head !== parent && (await git`git apply --check --reverse ${patch}`).code === 0) {
      await log(`   ✅ The current checkout contains the preserved work. The recovery branch is kept until the work is published.`);
      return { status: 'already-applied', recoveryBranch, commit, files, feedbackLines: [] };
    }
    const dirty = text(await git`git status --porcelain --untracked-files=no`);
    if (head === parent && !dirty && (await git`git apply --check ${patch}`).code === 0) {
      const applied = await git`git apply ${patch}`;
      if (applied.code !== 0) throw new Error(`git apply failed: ${commandError(applied)}`);
      await log(`   ✅ Restored it to the working tree as uncommitted changes (${files.length} file${files.length === 1 ? '' : 's'}); the recovery branch is kept`);
      return {
        status: 'applied',
        recoveryBranch,
        commit,
        files,
        feedbackLines: [`Work the previous run left uncommitted when it failed was preserved on ${where} and has been restored to the working tree as uncommitted changes. Review it, keep and commit what is correct, and discard the rest.`],
      };
    }
    await log(`   ⚠️ Not restored automatically: ${head === parent ? 'the working tree has changes' : 'the pull request branch has moved on since it was preserved'}`, { level: 'warning' });
    return {
      status: 'not-applied',
      recoveryBranch,
      commit,
      files,
      feedbackLines: [`Work the previous run left uncommitted when it failed is preserved on ${where}, which is not part of this pull request and could not be restored automatically. Inspect it with \`git fetch ${remote} ${recoveryBranch}\` and \`git diff HEAD ${remote}/${recoveryBranch}\` (or \`git show ${commit.slice(0, 8)}\`), and bring over what this pull request still needs.`],
    };
  } catch (error) {
    await log(`⚠️ Could not check ${recoveryBranch} for preserved work: ${error.message}`, { level: 'warning', verbose: true });
    return { status: 'error', recoveryBranch, feedbackLines: [] };
  } finally {
    if (patchDir) await rm(patchDir, { recursive: true, force: true }).catch(() => {});
  }
};

/**
 * solve.mjs entry point: restores the work and returns `feedbackLines` with what the session must be told appended.
 * @param {string[]|null} feedbackLines
 * @param {Parameters<typeof restoreRecoveryBranchWork>[0]} params
 * @returns {Promise<string[]|null>}
 */
export const withRestoredRecoveryBranchWork = async (feedbackLines, params) => {
  const restored = await restoreRecoveryBranchWork(params);
  return restored.feedbackLines.length > 0 ? [...(feedbackLines ?? []), ...restored.feedbackLines] : feedbackLines;
};

export default { restoreRecoveryBranchWork, withRestoredRecoveryBranchWork };
