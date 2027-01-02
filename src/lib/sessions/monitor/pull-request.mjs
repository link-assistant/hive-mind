import { cloudItems } from '../../git-hosting/hosts.mjs';
import fs from 'fs/promises';
import { scanLogTextChunks } from '../../logging/bounded-read.mjs';
import { createSessionPullRequestUrlScanner, lookupSessionPullRequestUrl } from '../../github/pulls/session-own-pr.mjs';
import { sessionLogStartBytes } from '../recovery-footer.mjs';
import { taskLink } from '../task-target.mjs';
import { getSessionIssueContext, scanLogForLivePullRequestUrl } from '../live-pr-link.mjs';
async function resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose = false, readFile = fs.readFile, rejectedUrls = null } = {}) {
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
  if (sessionInfo.urlContext?.type === 'pull') return sessionInfo.urlContext.normalized || sessionInfo.url || null;
  let ctx = getSessionIssueContext(sessionInfo);
  const origin = taskLink(sessionInfo.url) || sessionInfo.urlContext || ctx;
  // A repository task can discover its PR before the combined issue.
  // Keep only producer records on the submitted repository.
  const known = sessionInfo.resolvedPullRequestUrl || sessionInfo.livePullRequest?.shownUrl;
  const repository = origin?.owner && origin.repo ? { ...origin, type: 'repo' } : null;
  const sameRepository = link => {
    return repository && link && (repository.provider || 'github') === (link.provider || 'github') && repository.owner.toLowerCase() === link.owner.toLowerCase() && repository.repo.toLowerCase() === link.repo.toLowerCase();
  };
  const candidate = taskLink(known);
  const confirmed = candidate?.type === 'pull' && sameRepository(candidate) ? candidate.normalized : null;
  if (confirmed && (ctx || origin.type !== 'repo' || sessionInfo.command === 'hive')) return confirmed;
  if (ctx && !sameRepository(ctx)) return null;
  const logPath = statusResult?.logPath || sessionInfo.logPath;
  if (!ctx) {
    if (!repository || !logPath || sessionInfo.command === 'hive') return confirmed;
    const start = sessionLogStartBytes(sessionInfo);
    try {
      const scan = await scanLogForLivePullRequestUrl(logPath, repository, { offset: start, recordStart: start, completed: true });
      if (confirmed && scan.url && scan.url !== confirmed) return confirmed;
      if (scan.issueUrl) sessionInfo.resolvedIssueUrl = scan.issueUrl;
      if (confirmed) return confirmed;
      if (scan.url) return scan.url;
      ctx = taskLink(scan.issueUrl);
      if (!ctx) return null;
    } catch (error) {
      if (verbose) console.warn('[monitor] Repository task links unavailable', error.code || error.name);
      return confirmed;
    }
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

  const pullRequestUrlFromLog = await resolvePullRequestUrlFromSessionLog(logPath, ctx, { verbose, readFile, rejectedUrls });
  if (pullRequestUrlFromLog) return pullRequestUrlFromLog;
  if (verbose && logPath) {
    console.log(`[VERBOSE] No PR URL found for issue ${ctx.owner}/${ctx.repo}#${ctx.number} in session log ${logPath}`);
  } else if (verbose) {
    console.log(`[VERBOSE] No session log path available for PR URL fallback for issue ${ctx.owner}/${ctx.repo}#${ctx.number}`);
  }
  return null;
}

export function extractPullRequestUrlFromText(text, { owner = null, repo = null, provider = null } = {}) {
  const links = cloudItems(text).filter(link => link.type === 'pull');
  if (!provider || provider === 'github') {
    for (const [, name, project, number] of String(text || '').matchAll(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g)) {
      links.push({ owner: name, repo: project, provider: 'github', canonical: `https://github.com/${name}/${project}/pull/${number}` });
    }
  }
  return links.find(link => (!provider || link.provider === provider) && (!owner || link.owner.toLowerCase() === owner.toLowerCase()) && (!repo || link.repo.toLowerCase() === repo.toLowerCase()))?.canonical ?? null;
}
