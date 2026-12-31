import { buildSessionNotificationOptions, rememberFloodWait } from './delivery.mjs';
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
import { editTaskStatus } from '../telegram/messages/task-status.mjs';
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
export async function scanLogForLivePullRequestUrl(logPath, ctx, { fsImpl = fsPromises, offset = 0, inode, recordStart, completed = false, chunkBytes = LIVE_PR_SCAN_CHUNK_BYTES, overlapBytes = LIVE_PR_SCAN_OVERLAP_BYTES } = {}) {
  const safeOffset = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  if (!logPath) return { url: null, offset: safeOffset };
  const handle = await fsImpl.open(logPath, 'r');
  try {
    const { size, ino } = await (handle.stat?.() ?? fsImpl.stat(logPath));
    const reset = size < safeOffset || (inode != null && ino !== inode);
    let cursor = reset ? 0 : safeOffset;
    // Persist only the byte range of the unfinished record, never log text.
    // Legacy cursors have no boundary and use a short look-behind.
    let start = reset ? 0 : (recordStart ?? Math.max(0, cursor - overlapBytes));
    const end = completed ? size : Math.min(size, cursor + chunkBytes);
    const links = {};
    const limit = 2 * LIVE_PR_SCAN_CHUNK_BYTES;
    let skip = start > 0 && recordStart == null && !reset;
    if (cursor - start > limit) skip = true;
    let position = skip && cursor - start > limit ? cursor : start;
    let tail = Buffer.alloc(0);
    while (position < end) {
      const buffer = Buffer.alloc(Math.min(chunkBytes, end - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      cursor = Math.max(cursor, position);
      const block = Buffer.concat([tail, buffer.subarray(0, bytesRead)]);
      const boundary = completed && position === size ? block.length : block.lastIndexOf(10) + 1;
      if (boundary) {
        const first = skip ? block.indexOf(10) + 1 : 0;
        if (!skip || first > 0) {
          const found = discoverTaskLinks(block.subarray(first, boundary).toString('utf8'), ctx);
          links.prUrl ??= found.prUrl;
          links.issueUrl ??= found.issueUrl;
        }
        skip = false;
        start = position - block.length + boundary;
      }
      tail = block.subarray(boundary);
      if (tail.length > limit) {
        tail = Buffer.alloc(0);
        skip = true;
      }
      if (links.prUrl && links.issueUrl) break;
    }
    return { url: links.prUrl || null, issueUrl: links.issueUrl, offset: cursor, recordStart: start, inode: ino };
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
export async function reportLivePullRequestLink({ lookupIssue = lookupPullRequestIssue, completed = false, bot, sessionName, sessionInfo, statusResult = null, verbose = false, persist = () => {}, fsImpl = fsPromises, editMessage = editTaskStatus, now = Date.now() } = {}) {
  try {
    if (!sessionInfo || sessionInfo.command === 'hive') return null;
    const state = sessionInfo.livePullRequest || {};
    const redraw = async url => {
      if (sessionInfo.recoveryLifecycle && !sessionInfo.messageId) return null;
      if (completed || sessionInfo.stopDeliveredAt || sessionInfo.stopPending || sessionInfo.paused || sessionInfo.pausedAt || sessionInfo.completionStatus || !bot?.telegram || !sessionInfo.messageId) return url;
      // Save the delivery intent separately from the log cursor. On retry,
      // render the current wait or execution header, never a saved message.
      const link = (sessionInfo.livePullRequest ??= {});
      link.pending = { url, next: Math.max(now, link.pending?.next || 0, sessionInfo.telegramRetryAt || 0) };
      persist();
      if (link.pending.next > now) return null;
      try {
        const recovery = sessionInfo.recoveryLifecycle;
        const message = recovery ? [sessionInfo.recoveryContext?.restart, (await import('./recovery-lifecycle.mjs')).formatRecoveryLifecycle({ ...recovery, sessionName, executionUuid: sessionInfo.executionUuid, at: new Date(now).toISOString() }), sessionInfo.recoveryContext?.note, sessionInfo.recoveryContext?.diagnostics, sessionInfo.infoBlock].filter(Boolean).join('\n\n') : formatLivePullRequestMessage({ sessionName, sessionInfo });
        await editMessage(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, message, { locale: sessionInfo.locale || null, ...buildSessionNotificationOptions(sessionInfo, verbose) });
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
    const retry = () => (state.pending && !completed && state.pending.next <= now ? redraw(state.pending.url) : null);
    if (sessionInfo.urlContext?.type === 'pull') {
      const ctx = sessionInfo.urlContext;
      if (!ctx.normalized || sessionInfo.stopDeliveredAt || (!completed && now - sessionInfo.issueCheckedAt < 60000)) return await retry();
      sessionInfo.issueCheckedAt = now;
      const url = await lookupIssue(ctx);
      if (url === undefined) return await retry();
      const locale = sessionInfo.locale || null;
      const block = appendIssueLine(sessionInfo.infoBlock, url, { locale });
      if (url === sessionInfo.resolvedIssueUrl && block === sessionInfo.infoBlock) return await retry();
      sessionInfo.resolvedIssueUrl = ctx.resolvedIssueUrl = url;
      sessionInfo.infoBlock = block;
      persist();
      return await redraw(url);
    }
    const ctx = getSessionIssueContext(sessionInfo) || sessionInfo.urlContext || taskLink(sessionInfo.url);
    if (state.shownUrl && (ctx?.type === 'issue' || sessionInfo.resolvedIssueUrl)) return await retry();
    const logPath = statusResult?.logPath || sessionInfo.logPath || null;
    if (!ctx || !logPath) return await retry();
    let scan;
    try {
      scan = await scanLogForLivePullRequestUrl(logPath, ctx, { fsImpl, offset: state.offset || 0, inode: state.inode, recordStart: state.recordStart, completed });
    } catch (error) {
      if (state.pending) return await retry();
      throw error;
    }
    const locale = sessionInfo.locale || null;
    const stamp = new Date(now).toISOString();
    sessionInfo.livePullRequest = { ...state, offset: scan.offset, inode: scan.inode, recordStart: scan.recordStart };
    let changed = false;
    const discovered = ctx.type === 'issue' ? sessionInfo.fixProgress?.issueUrl : scan.issueUrl;
    if (discovered && !sessionInfo.resolvedIssueUrl) {
      sessionInfo.resolvedIssueUrl = discovered;
      sessionInfo.infoBlock = appendIssueLine(sessionInfo.infoBlock || escapeMarkdown(sessionInfo.url || discovered), discovered, { locale });
      sessionInfo.livePullRequest.issueDiscoveredAt = stamp;
      changed = true;
    }
    if (!scan.url || scan.url === state.shownUrl) {
      if (!changed) return await retry();
      persist();
      return await redraw(discovered);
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
