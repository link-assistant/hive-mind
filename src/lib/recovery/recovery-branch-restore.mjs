#!/usr/bin/env node

// Issue #4079: a failed run preserves its uncommitted work on `recovery/<branch>` (issue #2315),
// but the next `solve` of the same pull request starts from a fresh clone of the PR branch and
// never looked there, so the work was lost unless an operator noticed the branch. On a continue
// run this module finds that branch and:
//
// - applies its changes to the working tree (uncommitted, for the session to review and commit)
//   when the PR branch is still at the commit the work was preserved from;
// - does nothing when the PR branch already contains those changes;
// - otherwise (the PR branch moved on and the changes no longer apply cleanly) tells the session
//   where the work is, so it can bring over what is still needed.
//
// Only prune a proven duplicate using an explicit lease. Like lib/git/critical-error-commit.mjs this
// is dependency-light (receives `$` and `log`) and never throws.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recoveryBranchFor } from '../git/critical-error-commit.mjs';

const RESTORE_TIMEOUT_MS = 2 * 60_000;
const text = result => result?.stdout?.toString().trim() || '';

// git cherry ignores whitespace, including spaces inside string literals.
// Compare complete saved paths at a single published revision. This also
// handles an unrelated file committed alongside the restore, then later edits.
async function publishedWork(git, parent, commit, head, files) {
  if ((await git`git merge-base --is-ancestor ${commit} ${head}`).code === 0) return true;
  // Bound argument size and the number of comparisons. Ambiguity keeps the backup.
  if (!files.length || files.join('\0').length > 16384 || files.some(file => file.includes('\uFFFD'))) return false;
  const history = await git`git --literal-pathspecs log --format=%H --ancestry-path --full-history -n 32 ${parent + '..' + head} -- ${files}`;
  if (history.code !== 0) return false;
  for (const revision of text(history).split('\n')) {
    if (!/^[a-f0-9]{40,64}$/.test(revision)) continue;
    const diff = await git`git --literal-pathspecs diff --quiet --no-ext-diff --no-renames --ignore-submodules=none ${commit} ${revision} -- ${files}`;
    if (diff.code === 0) return true;
  }
  return false;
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
  const git = $({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(RESTORE_TIMEOUT_MS) });
  const recoveryBranch = recoveryBranchFor(branchName);
  let patchDir = null;
  try {
    const listing = await git`git ls-remote --heads ${remote} ${`refs/heads/${recoveryBranch}`} 2>&1`;
    if (listing.code !== 0) throw new Error(`git ls-remote ${remote} failed: ${text(listing)}`);
    const commit = text(listing).split(/\s+/)[0];
    if (!/^[0-9a-f]{40,64}$/.test(commit || '')) return { status: 'none', recoveryBranch, feedbackLines: [] };
    await log(`\n🛟 Found work preserved by a previous run on ${recoveryBranch} (${commit.slice(0, 8)})`);
    const fetched = await git`git fetch --no-tags ${remote} ${`+refs/heads/${recoveryBranch}:refs/remotes/${remote}/${recoveryBranch}`} 2>&1`;
    if (fetched.code !== 0) throw new Error(`git fetch ${recoveryBranch} failed: ${text(fetched)}`);
    const parent = text(await git`git rev-parse ${`${commit}^`}`);
    const head = text(await git`git rev-parse HEAD`);
    const names = await git`git diff --no-renames --ignore-submodules=none --name-only -z ${parent} ${commit}`;
    if (names.code !== 0) throw new Error(`Cannot list files preserved on ${recoveryBranch}`);
    const files = names.stdout.toString().split('\0').filter(Boolean);
    if (head !== parent) {
      // Check published history even when later edits prevent reverse application.
      const published = text(await git`git ls-remote --heads ${remote} ${'refs/heads/' + branchName}`).split(/\s+/)[0];
      if (published === head && /^[a-f0-9]{40,64}$/.test(parent) && (await git`git merge-base --is-ancestor ${parent} ${head}`).code === 0) {
        if (await publishedWork(git, parent, commit, head, files)) {
          const ref = 'refs/heads/' + recoveryBranch;
          const prune = await git`git push ${'--force-with-lease=' + ref + ':' + commit} ${remote} ${':' + ref}`;
          await log(`Preserved work already published. ${prune.code === 0 ? 'Removed' : 'Kept'} ${recoveryBranch}.`);
          return { status: 'already-applied', recoveryBranch, commit, feedbackLines: [] };
        }
      }
    }
    patchDir = await mkdtemp(join(tmpdir(), 'hive-mind-recovery-'));
    const patch = join(patchDir, 'recovery.patch');
    const diff = await git`git diff --binary --full-index ${parent} ${commit} --output=${patch}`;
    if (diff.code !== 0) throw new Error(`git diff of ${recoveryBranch} failed: ${text(diff)}`);
    const where = `\`${recoveryBranch}\` (commit ${commit.slice(0, 8)}, ${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''})`;

    if (head !== parent && (await git`git apply --check --reverse ${patch} 2>&1`).code === 0) {
      await log(`   ✅ The pull request branch already contains it; nothing to restore`);
      return { status: 'already-applied', recoveryBranch, commit, files, feedbackLines: [] };
    }
    const dirty = text(await git`git status --porcelain --untracked-files=no`);
    if (head === parent && !dirty && (await git`git apply --check ${patch} 2>&1`).code === 0) {
      const applied = await git`git apply ${patch} 2>&1`;
      if (applied.code !== 0) throw new Error(`git apply failed: ${text(applied)}`);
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
