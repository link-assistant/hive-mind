/**
 * Resolve the pull request a finished (or running) session worked on: the
 * session's own linked PR first, then the `PR URL:` line solve printed in the
 * session log. Extracted from session-monitor.lib.mjs (issue #4261) to keep
 * that module under the file-size limit; behavior is unchanged.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1688
 * @see https://github.com/link-assistant/hive-mind/issues/2891
 */
import fs from 'fs/promises';
import { scanLogTextChunks } from './log-bounded-read.lib.mjs';
import { getSessionIssueContext } from './session-live-pr-link.lib.mjs';
import { createSessionPullRequestUrlScanner, lookupSessionPullRequestUrl } from './session-own-pr.lib.mjs';
const GITHUB_PULL_REQUEST_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)/g;
export function extractPullRequestUrlFromText(text, { owner = null, repo = null } = {}) {
  if (!text) return null;
  const expectedOwner = owner ? String(owner).toLowerCase() : null;
  const expectedRepo = repo ? String(repo).toLowerCase() : null;
  const value = String(text);
  GITHUB_PULL_REQUEST_URL_RE.lastIndex = 0;
  let match;
  while ((match = GITHUB_PULL_REQUEST_URL_RE.exec(value)) !== null) {
    const [, matchOwner, matchRepo, pullNumber] = match;
    if (expectedOwner && matchOwner.toLowerCase() !== expectedOwner) continue;
    if (expectedRepo && matchRepo.toLowerCase() !== expectedRepo) continue;
    return `https://github.com/${matchOwner}/${matchRepo}/pull/${pullNumber}`;
  }
  return null;
}
export async function resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose = false, readFile = fs.readFile, rejectedUrls = null } = {}) {
  if (!logPath) return null;
  try {
    // Issue #2189: this used to be `readFile(logPath, 'utf8')`, run once per
    // monitor tick for a session the bot never marked handled — a 134 MB
    // transcript pulled into the bot's own heap over and over. The chunked scan
    // still covers the whole log, one chunk at a time, and stops at the
    // `PR URL:` line solve prints when it creates or reuses the PR. Issue #2891:
    // that line wins over the first PR the agent merely mentioned.
    const scanner = createSessionPullRequestUrlScanner(ctx, { rejectedUrls });
    const pullRequestUrl = (await scanLogTextChunks(logPath, scanner.onText, { readFile, verbose })) || scanner.result();
    if (pullRequestUrl && verbose) {
      console.log(`[VERBOSE] Found PR ${pullRequestUrl} in completed session log ${logPath}`);
    }
    return pullRequestUrl;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect session log ${logPath} for PR URL: ${error?.message || error}`);
    }
    return null;
  }
}
/**
 * Look up the URL of a pull request linked to the issue this session worked on.
 * Returns null when the session was already operating on a PR, the URL context
 * is missing, or no linked PR exists.
 *
 * Lazy-loads the GitHub batch helper so unrelated tests/imports don't pull
 * GitHub deps. Tests can override the lookup via `options.lookupLinkedPullRequest`.
 *
 * @param {Object} sessionInfo
 * @param {Object} [options]
 * @param {boolean} [options.verbose]
 * @param {Function} [options.lookupLinkedPullRequest] - Optional override `(ctx) => Promise<string|null>`
 * @param {Object} [options.statusResult] - Completed start-command status payload, including logPath
 * @param {Function} [options.readFile] - Optional test override for reading session logs
 * @returns {Promise<string|null>} PR URL or null
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1688
 * @see https://github.com/link-assistant/hive-mind/issues/1905
 */
export async function resolvePullRequestUrlForSession(sessionInfo, { verbose = false, lookupLinkedPullRequest = null, statusResult = null, readFile = fs.readFile } = {}) {
  // Issue #3469: `/fix` starts on a repository URL; its issue is the one it created.
  const ctx = getSessionIssueContext(sessionInfo);
  if (!ctx) return null;
  // Issue #2189: a completion that has to be retried must not re-run the linked-PR
  // lookup (an API round trip, then a scan of the session log). The answer cannot
  // change for a session that has already finished, so remember it.
  if (typeof sessionInfo.resolvedPullRequestUrl === 'string' && sessionInfo.resolvedPullRequestUrl) {
    if (verbose) console.log(`[VERBOSE] Reusing resolved pull request ${sessionInfo.resolvedPullRequestUrl} for this session (not looked up again)`);
    return sessionInfo.resolvedPullRequestUrl;
  }
  // Issue #2891: the session's own PR (branch `issue-<n>-*`), never the first
  // linked one, which can be a parent plan PR on another issue's branch.
  const rejectedUrls = new Set();
  if (typeof lookupLinkedPullRequest === 'function') {
    const linkedPullRequestUrl = await lookupLinkedPullRequest(ctx);
    if (linkedPullRequestUrl) return linkedPullRequestUrl;
  } else {
    try {
      const linkedPullRequestUrl = await lookupSessionPullRequestUrl(ctx, { rejectedUrls, verbose });
      if (linkedPullRequestUrl) return linkedPullRequestUrl;
    } catch (error) {
      if (verbose) {
        console.log(`[VERBOSE] batchCheckPullRequestsForIssues failed for ${ctx.owner}/${ctx.repo}#${ctx.number}: ${error?.message || error}`);
      }
    }
  }
  const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
  const pullRequestUrlFromLog = await resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose, readFile, rejectedUrls });
  if (pullRequestUrlFromLog) return pullRequestUrlFromLog;
  if (verbose && logPath) {
    console.log(`[VERBOSE] No PR URL found for issue ${ctx.owner}/${ctx.repo}#${ctx.number} in session log ${logPath}`);
  } else if (verbose) {
    console.log(`[VERBOSE] No session log path available for PR URL fallback for issue ${ctx.owner}/${ctx.repo}#${ctx.number}`);
  }
  return null;
}
