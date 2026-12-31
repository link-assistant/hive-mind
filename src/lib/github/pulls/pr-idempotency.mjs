#!/usr/bin/env node
import { shellQuote } from '../../runtime/shell-command.mjs';
import { confirmedExecOutput } from '../../runtime/exec-receipt.mjs';
import { currentHost, pullUrlFor } from '../../git-hosting/context.mjs';

/**
 * Make `gh pr create` safe to retry.
 *
 * Issue #2168: `gh pr create` aborted a solve run on GitHub's transient
 * GraphQL internal error. The fix is to retry — but a mutation that failed
 * *after* GitHub committed it (a 5xx on the response path, not the request
 * path) would make the retry fail again with
 *
 *   GraphQL: A pull request already exists for konard:issue-4804-203a323f30b1.
 *
 * which is not transient and would abort the run just the same, only one step
 * later. Retrying a write is only correct when the write is idempotent, so
 * this module turns "already exists" into "here is the pull request you were
 * trying to create".
 */

/**
 * Combined text of an error-ish value, mirroring the collector used by the
 * transient classifier.
 */
const errorText = error => {
  if (!error) return '';
  if (typeof error === 'string') return error;
  const parts = [];
  if (typeof error.message === 'string') parts.push(error.message);
  if (error.stderr) parts.push(error.stderr.toString());
  if (error.stdout) parts.push(error.stdout.toString());
  if (error.cause) parts.push(errorText(error.cause));
  return parts.join('\n');
};

/**
 * Detect `gh pr create`'s "a pull request already exists" rejection.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export const isPullRequestAlreadyExistsError = error => {
  const text = errorText(error).toLowerCase();
  if (!text) return false;
  return (text.includes('merge request') || text.includes('pull request')) && text.includes('already exists');
};

// Both creation readback and duplicate recovery must identify the same request.
export function matchesPullRequest(row, { owner, repo, headRef, source, base, expectedSha }) {
  if (!Number.isSafeInteger(row?.number) || row.number < 1 || row.state !== 'OPEN' || typeof row.url !== 'string' || row.url.toLowerCase() !== pullUrlFor(owner, repo, row.number).toLowerCase()) return false;
  if (row.headRefName !== headRef.split(':').at(-1)) return false;
  const actual = row.headRepository?.nameWithOwner || `${row.headRepositoryOwner?.login}/${row.headRepository?.name}`;
  const expected = source || (headRef.includes(':') ? headRef.split(':')[0] + (currentHost().name === 'github' ? '/' + repo : '') : owner + '/' + repo);
  return actual.toLowerCase() === expected.toLowerCase() && (!base || row.baseRefName === base) && (!expectedSha || row.headRefOid === expectedSha);
}

/**
 * Look up the pull request that already exists for `headRef`.
 *
 * `gh pr list --head` matches on the branch name; for a fork the head is
 * `owner:branch`, and GitHub still indexes it under the bare branch name, so
 * the bare name is what we query with. Other adapters match both the source
 * project and the branch, so retain the entire path there.
 *
 * @param {object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {string} params.headRef - branch name, with or without an `owner:` prefix.
 * @param {(command: string, options?: object) => Promise<{stdout: string}>} params.execGh - retry-wrapped exec (e.g. `execGhWithRetry`).
 * @param {(msg: string, options?: object) => Promise<void>|void} [params.log]
 * @returns {Promise<string|null>} PR URL, or null when none could be resolved.
 */
export const findExistingPullRequestUrl = async options => {
  const { owner, repo, headRef, execGh, log } = options;
  const branch = currentHost().name === 'github' && String(headRef || '').includes(':') ? String(headRef).split(':').pop() : String(headRef || '');
  if (!branch) return null;
  try {
    const ref = /^[\w./:-]+$/.test(branch) ? branch : shellQuote(branch);
    const result = await execGh(`gh pr list --repo ${owner}/${repo} --head ${ref} --state open --limit 100 --json url,number,state,headRefName,headRefOid,baseRefName,headRepository,headRepositoryOwner`, {
      label: 'gh pr list (existing PR lookup)',
    });
    if (!confirmedExecOutput(result)) return null;
    const parsed = JSON.parse(result.stdout);
    const matches = Array.isArray(parsed) && parsed.length < 100 ? parsed.filter(row => matchesPullRequest(row, options)) : [];
    const first = matches.length === 1 ? matches[0] : null;
    if (first?.url) {
      if (log) await Promise.resolve(log(`   Recovered existing PR #${first.number} (${first.state}) for head ${branch}: ${first.url}`));
      return first.url;
    }
  } catch (lookupError) {
    if (log) await Promise.resolve(log(`   Could not look up the existing PR for head ${branch}: ${lookupError.message}`, { level: 'warn' }));
  }
  return null;
};

export default {
  isPullRequestAlreadyExistsError,
  findExistingPullRequestUrl,
};
