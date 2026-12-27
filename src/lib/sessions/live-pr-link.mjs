import { rememberFloodWait } from './delivery.mjs';
import { currentProgress } from './current-progress.mjs';
import { cloudItems } from '../git-hosting/hosts.mjs';
/**
 * Show a work session's pull request link in its Telegram status message as
 * soon as the PR exists (issue #3469).
 *
 * The link used to appear only in the completion message, and only for sessions
 * started on an issue URL: `/fix` starts on a repository URL and creates its
 * issue itself, so its "✅ Work session finished" reply named the issue and
 * never the pull request. While any session was running the reply said only
 * "⏳ Executing..." for the whole run, often more than an hour.
 *
 * The monitor now reads the growing session log incrementally (a bounded byte
 * range per tick, never the whole transcript) for the `PR URL:` line that solve
 * prints when it creates or reuses its PR, and edits the running reply once.
 * Only that labelled line is trusted while the session runs: a PR the agent
 * merely mentions is not the session's own (#2891).
 */
import { escapeMarkdown } from '../telegram/messages/telegram-markdown.mjs';
import fsPromises from 'fs/promises';
import { discoverTaskLinks } from './task-links.mjs';
import { taskLink } from './task-target.mjs';
import { safeEditMessageText } from '../telegram/messages/telegram-safe-reply.mjs';
import { lookupPullRequestIssue } from '../github/issues/pull-request-issue-url.mjs';
import { appendIssueLine, appendPullRequestLine, formatExecutingWorkSessionMessage } from '../logging/work-session-formatting.mjs';
import { formatLaunchedFixMessage } from '../cli/fix/progress.mjs';

/** Bytes of new log text inspected per monitor tick. */
export const LIVE_PR_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
/** Bytes re-read before the saved offset so a line split across ticks is still found. */
export const LIVE_PR_SCAN_OVERLAP_BYTES = 1024;

const ISSUE_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([0-9]+)/;

/** `{owner, repo, number, type: 'issue', normalized}` for a GitHub issue URL, or null. */
export function parseIssueUrlContext(url) {
  const cloud = cloudItems(url).find(item => item.type === 'issue');
  if (cloud?.valid && cloud.type === 'issue') return cloud;
  const match = ISSUE_URL_RE.exec(String(url || ''));
  if (!match) return null;
  const [, owner, repo, number] = match;
  return { owner, repo, number: Number(number), type: 'issue', normalized: `https://github.com/${owner}/${repo}/issues/${number}` };
}

/**
 * The issue a session works on: its start URL for `/solve` and `/task`, or the
 * issue `/fix` created (from its progress markers, else from the info block line
 * the progress reporter added). Null for sessions with no single issue (`/hive`).
 */
export function getSessionIssueContext(sessionInfo) {
  const ctx = sessionInfo?.urlContext;
  if (ctx?.type === 'issue' && ctx.owner && ctx.repo && ctx.number) return ctx;
  if (ctx?.type === 'pull' || sessionInfo?.resolvedIssueUrl) return parseIssueUrlContext(sessionInfo.resolvedIssueUrl);
  if (sessionInfo?.command !== 'fix') return null;
  const fromProgress = parseIssueUrlContext(sessionInfo.fixProgress?.issueUrl);
  if (fromProgress) return fromProgress;
  // The info block is Markdown-escaped (`\_`), so unescape before matching.
  return parseIssueUrlContext(String(sessionInfo.infoBlock || '').replace(/\\([_*[\]`])/g, '$1'));
}

/**
 * Scan the log bytes appended since `offset` for solve's `PR URL:` line.
 *
 * @returns {Promise<{url: string|null, offset: number}>} The PR URL (if found)
 *   and the byte offset the next scan starts from.
 */
export async function scanLogForLivePullRequestUrl(logPath, ctx, { fsImpl = fsPromises, offset = 0, inode, chunkBytes = LIVE_PR_SCAN_CHUNK_BYTES, overlapBytes = LIVE_PR_SCAN_OVERLAP_BYTES } = {}) {
  const safeOffset = Number.isFinite(offset) && offset > 0 ? offset : 0;
  if (!logPath) return { url: null, offset: safeOffset };
  const { size, ino } = await fsImpl.stat(logPath);
  // A truncated or replaced log restarts from the beginning.
  const from = size < safeOffset || (inode && ino !== inode) ? 0 : Math.max(0, safeOffset - overlapBytes);
  const to = Math.min(size, from + chunkBytes);
  if (to <= from) return { url: null, offset: size < safeOffset ? 0 : safeOffset };
  const handle = await fsImpl.open(logPath, 'r');
  try {
    const buffer = Buffer.alloc(to - from);
    const { bytesRead } = await handle.read(buffer, 0, to - from, from);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const links = discoverTaskLinks(text.slice(from ? text.indexOf('\n') + 1 : 0, text.lastIndexOf('\n') + 1), ctx);
    return { url: links.prUrl || null, issueUrl: links.issueUrl, offset: from + bytesRead, inode: ino };
  } finally {
    await handle.close();
  }
}

/** The running reply with the PR line added to its info block. @telegram-markdown */
export function formatLivePullRequestMessage({ sessionName, sessionInfo }) {
  const locale = sessionInfo.locale || null;
  // Issue #3505: /fix keeps its own status line (its issue line is already in
  // the info block, under the repository).
  const header = currentProgress(sessionInfo).header || sessionInfo.solveProgress?.header;
  if (sessionInfo.command === 'fix' && !header) return formatLaunchedFixMessage({ sessionName, sessionInfo, locale });
  return formatExecutingWorkSessionMessage({ sessionName, executionUuid: sessionInfo.executionUuid || null, isolationBackend: sessionInfo.isolationBackend || null, infoBlock: sessionInfo.infoBlock || '', locale, header: header || null }); // Issue #4091: keep /solve's phase header.
}

/**
 * Add the session's PR link to its running Telegram reply once solve printed it.
 *
 * Best effort. PR-origin sessions refresh their linked issue periodically and
 * on completion. Issue-origin sessions scan until the PR is found and
 * shown, unless a kill recovery owns the reply. The URL is remembered as
 * `resolvedPullRequestUrl`, so the completion message reuses it without another
 * GitHub lookup.
 *
 * @returns {Promise<string|null>} The PR URL when the reply was updated.
 */
export async function reportLivePullRequestLink({ lookupIssue = lookupPullRequestIssue, completed = false, bot, sessionName, sessionInfo, statusResult = null, verbose = false, persist = () => {}, fsImpl = fsPromises, editMessage = safeEditMessageText, now = Date.now() } = {}) {
  try {
    if (!sessionInfo || sessionInfo.command === 'hive') return null;
    const state = sessionInfo.livePullRequest || {};
    const redraw = async url => {
      if (sessionInfo.recoveryLifecycle) return null;
      if (completed || sessionInfo.stopDeliveredAt || sessionInfo.stopPending || sessionInfo.paused || sessionInfo.pausedAt || sessionInfo.completionStatus || !bot?.telegram || !sessionInfo.messageId) return url;
      // Save the delivery intent separately from the log cursor. On retry,
      // render the current wait or execution header, never a saved message.
      const link = (sessionInfo.livePullRequest ??= {});
      link.pending = { url, next: Math.max(now, sessionInfo.telegramRetryAt || 0) };
      persist();
      if (link.pending.next > now) return null;
      try {
        await editMessage(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, formatLivePullRequestMessage({ sessionName, sessionInfo }), { locale: sessionInfo.locale || null, verbose });
      } catch (error) {
        if (!/message is not modified/i.test(error?.message || '')) {
          rememberFloodWait(sessionInfo, error, now);
          const code = error.response?.error_code;
          if (code >= 400 && code < 500 && code !== 429) delete link.pending;
          else link.pending.next = now + 1000 * Math.max(30, Number(error.response?.parameters?.retry_after) || 0);
          link.delivery = 'unconfirmed';
          persist();
          console.warn('[live-pr-link] Telegram update failed', code || 'transport');
          return null;
        }
      }
      delete link.pending;
      link.delivery = 'delivered';
      link.deliveredAt = new Date(now).toISOString();
      persist();
      return url;
    };
    if (state.pending && !completed) return state.pending.next > now ? null : await redraw(state.pending.url);
    if (sessionInfo.urlContext?.type === 'pull') {
      const ctx = sessionInfo.urlContext;
      if (!ctx.normalized || sessionInfo.stopDeliveredAt || (!completed && now - sessionInfo.issueCheckedAt < 60000)) return null;
      sessionInfo.issueCheckedAt = now;
      const url = await lookupIssue(ctx);
      if (url === undefined) return null;
      const locale = sessionInfo.locale || null;
      const block = appendIssueLine(sessionInfo.infoBlock, url, { locale });
      if (url === sessionInfo.resolvedIssueUrl && block === sessionInfo.infoBlock) return null;
      sessionInfo.resolvedIssueUrl = ctx.resolvedIssueUrl = url;
      sessionInfo.infoBlock = block;
      persist();
      return await redraw(url);
    }
    const ctx = getSessionIssueContext(sessionInfo) || sessionInfo.urlContext || taskLink(sessionInfo.url);
    if (state.shownUrl && (ctx?.type === 'issue' || sessionInfo.resolvedIssueUrl)) return null;
    const logPath = statusResult?.logPath || sessionInfo.logPath || null;
    if (!ctx || !logPath) return null;
    const scan = await scanLogForLivePullRequestUrl(logPath, ctx, { fsImpl, offset: state.offset || 0, inode: state.inode });
    const locale = sessionInfo.locale || null;
    const stamp = new Date(now).toISOString();
    sessionInfo.livePullRequest = { ...state, offset: scan.offset, inode: scan.inode };
    let changed = false;
    if (scan.issueUrl && !sessionInfo.resolvedIssueUrl && ctx.type !== 'issue') {
      sessionInfo.resolvedIssueUrl = scan.issueUrl;
      sessionInfo.infoBlock = appendIssueLine(sessionInfo.infoBlock, scan.issueUrl, { locale });
      sessionInfo.livePullRequest.issueDiscoveredAt = stamp;
      changed = true;
    }
    if (!scan.url || scan.url === state.shownUrl) {
      if (!changed) return null;
      persist();
      return await redraw(scan.issueUrl);
    }
    if (sessionInfo.resolvedPullRequestUrl && sessionInfo.resolvedPullRequestUrl !== scan.url) {
      sessionInfo.infoBlock = String(sessionInfo.infoBlock || '')
        .replaceAll(escapeMarkdown(sessionInfo.resolvedPullRequestUrl), escapeMarkdown(scan.url))
        .replaceAll(sessionInfo.resolvedPullRequestUrl, scan.url);
    }
    sessionInfo.resolvedPullRequestUrl = scan.url;
    sessionInfo.infoBlock = appendPullRequestLine(sessionInfo.infoBlock || '', scan.url, { locale });
    Object.assign(sessionInfo.livePullRequest, { shownUrl: scan.url, prDiscoveredAt: stamp });
    persist();
    if (verbose) console.log(`[VERBOSE] [live-pr-link] ${sessionName}: found ${scan.url} in ${logPath}; adding it to the running status message`);
    return await redraw(scan.url);
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] [live-pr-link] ${sessionName}: could not check the session log for its pull request: ${error?.message || error}`);
    return null;
  }
}
