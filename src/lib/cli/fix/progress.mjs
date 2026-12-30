/**
 * `/fix` progress markers shared by `fix.mjs` and the Telegram session monitor
 * (issue #3326).
 *
 * `/fix` creates its issue immediately, then waits for the default branch
 * CI/CD to finish before starting `/solve`. That wait can take many minutes,
 * during which the Telegram reply used to say only "⏳ Executing...". `fix.mjs`
 * now prints one `[HIVE-MIND FIX] {json}` line per phase change / poll, and the
 * monitor turns the latest one into a visible status: `🔄 Starting...` →
 * `⏳ Waiting for CI/CD on ... branch to finish...` → `⏳ Executing...`
 * (issue #3505).
 *
 * Kept free of GitHub/network imports so the Telegram bot can load it cheaply.
 */
import { buildSessionNotificationOptions, deliverProgress } from '../../sessions/delivery.mjs';
import { readLogTailText } from '../../logging/bounded-read.mjs';
import { editTaskStatus } from '../../telegram/messages/task-status.mjs';
import { formatExecutingWorkSessionMessage, insertInfoBlockUrlLine } from '../../logging/work-session-formatting.mjs';
import { escapeMarkdown } from '../../telegram/messages/telegram-markdown.mjs';
import { t } from '../../i18n/i18n.mjs';

function text(locale, key, fallback, params = {}) {
  if (locale) return t(key, params, { locale });
  return Object.entries(params).reduce((out, [name, value]) => out.split(`{{${name}}}`).join(String(value)), fallback);
}

export const FIX_PROGRESS_MARKER = '[HIVE-MIND FIX]';

/** Phases in the order `fix.mjs` goes through them. */
export const FIX_PROGRESS_PHASES = Object.freeze(['dependabot-discovery', 'dependabot-merge', 'dependabot-wait', 'dependency-scan', 'issue-creation', 'issue-created', 'waiting-for-ci', 'ci-finished', 'solving']);

/** Bytes of log tail inspected per monitor tick; markers are short and recent. */
export const FIX_PROGRESS_TAIL_BYTES = 32768;

export function fixProgressLogLine(event) {
  return `${FIX_PROGRESS_MARKER} ${JSON.stringify({ ...event, at: event.at || new Date().toISOString() })}`;
}

// CI workflows and Dependabot PR numbers are two independent lists.
export function createCiProgressReporter({ issueUrl, branch, timeoutMs, outstanding, log }) {
  let lastPendingKey = null;
  return ({ pending, waitedMs }) => {
    const pendingKey = pending.map(item => `${item.name}:${item.status}`).join(', ');
    if (pendingKey !== lastPendingKey) log(`   CI/CD still running: ${pendingKey}`);
    lastPendingKey = pendingKey;
    log(fixProgressLogLine({ phase: 'waiting-for-ci', outstanding, issueUrl, branch, pending, waitedMs, timeoutMs }));
  };
}

/** The latest valid `/fix` progress event in `logText`, or `null`. */
export function parseFixProgressEvent(logText) {
  // Two detached followers may flush older events after newer ones.
  let latest = null;
  const lines = String(logText || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^(?:\[[^\]]*\] )*[ \t]*\[HIVE-MIND FIX\] (\{.*\})\r?$/.exec(lines[i]);
    if (!match) continue;
    try {
      const event = JSON.parse(match[1]);
      if (!event || !FIX_PROGRESS_PHASES.includes(event.phase)) continue;
      if (!latest || (Date.parse(event.at) || 0) > (Date.parse(latest.at) || 0)) latest = event;
    } catch {
      // Tool output may quote or truncate markers.
    }
  }
  return latest;
}

export function formatDurationShort(ms) {
  const totalSeconds = Math.max(0, Math.round(Number(ms) / 1000) || 0);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function codeSpan(value) {
  return `\`${String(value ?? '').replace(/`/g, "'")}\``;
}

/**
 * The one-line status a `/fix` progress event shows above the session details.
 *
 * Issue #3505: the reply goes `🔄 Starting...` → `⏳ Waiting for CI/CD...` →
 * `⏳ Executing...`, one simple line per phase. The CI wait used to list every
 * pending workflow and a "waited X of Y" timer, and its outcome stayed in the
 * reply for the whole task; none of that is worth a permanent line (the CI/CD
 * results are commented on the issue instead). The issue link is not part of
 * the status either: it lives in the info block, under the repository line.
 * @telegram-markdown
 */
export function formatFixProgressStatus(event, { locale = null } = {}) {
  if (!event) return null;
  const utc = value => (Number.isFinite(value) ? new Date(value).toISOString().slice(11, 19) + ' UTC' : '?');
  const params = { ...event, next: utc(event.nextCheck), deadline: utc(event.deadline) };
  if (event.phase === 'dependabot-discovery') return text(locale, 'telegram.fix.dependabot_discovery', '🔍 Finding Dependabot PRs');
  if (event.phase === 'dependabot-merge') return text(locale, 'telegram.fix.dependabot_merge', '🔀 Merging Dependabot PRs · {{merged}}/{{total}}', params);
  if (event.phase === 'dependabot-wait') return text(locale, 'telegram.fix.dependabot_wait', '⏳ Waiting for Dependabot · PR #{{number}} ({{reason}}) · {{merged}}/{{total}} · {{remaining}} · ↻ {{next}} · ⏱ {{deadline}}', params);
  if (event.phase === 'dependency-scan') return text(locale, 'telegram.fix.dependency_scan', '🔍 Scanning dependencies');
  if (event.phase === 'issue-creation') return text(locale, 'telegram.fix.issue_creation', '📝 Preparing issue');
  if (event.outstanding?.length && ['waiting-for-ci', 'solving'].includes(event.phase)) {
    return (
      formatFixProgressStatus({ ...event, outstanding: null }, { locale }) +
      ' · Dependabot ' +
      event.outstanding
        .filter(Number.isSafeInteger)
        .map(number => '#' + number)
        .join(', ')
    );
  }
  if (event.phase === 'waiting-for-ci') {
    if (!event.branch) return text(locale, 'telegram.fix.waiting_for_ci_default_branch', '⏳ Waiting for CI/CD on the default branch to finish...');
    return text(locale, 'telegram.fix.waiting_for_ci', '⏳ Waiting for CI/CD on {{branch}} branch to finish...', { branch: codeSpan(event.branch) });
  }
  if (event.phase === 'solving') return text(locale, 'telegram.work_session_executing', '⏳ Executing...');
  if (event.phase === 'issue-created') return text(locale, 'telegram.fix.issue_created', '📝 Issue created');
  if (event.phase === 'ci-finished') return text(locale, 'telegram.fix.preparing_solver', '🔄 Preparing solver');
  return text(locale, 'telegram.work_session_starting', '🔄 Starting...');
}

/** `infoBlock` with the `/fix` issue line placed right under the repository line. @telegram-markdown */
export function addFixIssueToInfoBlock(infoBlock, issueUrl, { locale = null } = {}) {
  const block = String(infoBlock || '');
  if (!issueUrl || block.includes(issueUrl) || block.includes(escapeMarkdown(issueUrl))) return block;
  return insertInfoBlockUrlLine(block, `${text(locale, 'telegram.fix.issue_label', 'Issue')}: ${escapeMarkdown(issueUrl)}`, { locale });
}

/** The full Telegram reply text for a running `/fix` session. @telegram-markdown */
export function formatFixProgressMessage({ event, sessionName, sessionInfo = {}, locale = null }) {
  const status = formatFixProgressStatus(event, { locale });
  if (!status) return null;
  return formatExecutingWorkSessionMessage({ sessionName, executionUuid: sessionInfo.executionUuid || null, isolationBackend: sessionInfo.isolationBackend || null, infoBlock: sessionInfo.infoBlock || '', locale, header: status });
}

/**
 * The running reply of a launched `/fix` session: its latest progress status,
 * or `🔄 Starting...` until the first marker. `/fix` creates an issue and waits
 * for CI/CD before the task runs, so "⏳ Executing..." appears only once the
 * `solving` marker was seen (issue #3505).
 * @telegram-markdown
 */
export function formatLaunchedFixMessage({ sessionName, sessionInfo = {}, locale = null }) {
  return formatFixProgressMessage({ event: sessionInfo.fixProgress?.pending || sessionInfo.fixProgress?.event || { phase: 'starting' }, sessionName, sessionInfo, locale });
}

/**
 * Mirror the latest `/fix` progress marker into the Telegram reply.
 *
 * Best effort: never throws and never changes the task. Stops reading the log
 * once the `solving` phase was shown (or the markers scrolled out of the tail),
 * so long `/solve` logs are not re-read on every monitor tick.
 */
export async function reportFixProgress({ bot, sessionName, sessionInfo, statusResult = null, verbose = false, readTail = readLogTailText, persist = () => {} } = {}) {
  try {
    if (!sessionInfo || sessionInfo.command !== 'fix') return null;
    const state = sessionInfo.fixProgress || {};
    const now = Date.now();
    const maintenance = sessionInfo.args?.includes('--all');
    if (state.done && !maintenance) return null;
    const logPath = statusResult?.logPath || sessionInfo.logPath || null;
    if (!logPath) return null;
    if (sessionInfo.completionStatus) return null;
    const tail = parseFixProgressEvent(await readTail(logPath, { maxBytes: FIX_PROGRESS_TAIL_BYTES }));
    const event = state.pending && (!tail || Date.parse(tail.at) <= Date.parse(state.pending.at)) ? state.pending : tail;
    if (!event) {
      if (state.phase === 'solving' && !maintenance) {
        state.done = true;
        persist();
      }
      return null;
    }
    if ([state.event, sessionInfo.solveProgress?.event, sessionInfo.solveProgress?.pending].some(previous => Date.parse(event.at) < Date.parse(previous?.at))) return null;
    const key = JSON.stringify([event.phase, event.issueUrl || null, event.merged, event.total, event.number, event.reason, event.remaining, event.outstanding, Math.floor(event.nextCheck / 60000)]);
    if (key === state.key) {
      if (state.pending || Date.parse(event.at) > Date.parse(state.event?.at)) {
        sessionInfo.fixProgress = { ...state, pending: undefined, event };
        persist();
      }
      return null;
    }
    if (maintenance && event.issueUrl && event.issueUrl !== sessionInfo.resolvedIssueUrl) {
      const old = [sessionInfo.resolvedIssueUrl, sessionInfo.resolvedPullRequestUrl, sessionInfo.livePullRequest?.shownUrl].filter(Boolean);
      if (old.length) {
        sessionInfo.infoBlock = String(sessionInfo.infoBlock || '')
          .split('\n')
          .filter(line => !old.some(url => line.endsWith(url) || line.endsWith(escapeMarkdown(url))))
          .join('\n');
        delete sessionInfo.resolvedPullRequestUrl;
        const { offset, inode } = sessionInfo.livePullRequest || {};
        sessionInfo.livePullRequest = { offset, inode };
      }
      sessionInfo.resolvedIssueUrl = event.issueUrl;
      if (sessionInfo.urlContext) sessionInfo.urlContext.resolvedIssueUrl = event.issueUrl;
      persist();
    }
    const locale = sessionInfo.locale || null;
    // Issue #3505: the issue link goes into the info block with the first
    // marker that names it, under `Repository:`, and stays there unchanged
    // through every later status and the completion message.
    const infoBlock = addFixIssueToInfoBlock(sessionInfo.infoBlock, event.issueUrl, { locale });
    const message = formatFixProgressMessage({ event, sessionName, sessionInfo: { ...sessionInfo, infoBlock }, locale });
    if (!message || !bot?.telegram || !sessionInfo.messageId) return null;
    const delivered = await deliverProgress(sessionInfo, now, () => editTaskStatus(bot.telegram, sessionInfo.chatId, sessionInfo.messageId, undefined, message, { locale, ...buildSessionNotificationOptions(sessionInfo, verbose) }));
    if (!delivered) {
      sessionInfo.fixProgress = { ...state, pending: event, pendingHeader: formatFixProgressStatus(event, { locale }) };
      persist();
    }
    if (delivered) {
      // Kept for the completion message once live updates stop (issue #3469).
      sessionInfo.infoBlock = infoBlock;
      // Issue #3469: the issue URL and last event let the monitor resolve the
      // session's PR and redraw this status when the PR link is added.
      sessionInfo.fixProgress = { phase: event.phase, header: formatFixProgressStatus(event, { locale }), deliveredAt: new Date().toISOString(), key, issueUrl: event.issueUrl || null, event, done: event.phase === 'solving' && !maintenance };
      if (verbose) console.log(`[VERBOSE] [fix-progress] ${sessionName}: ${event.phase}${event.issueUrl ? ` ${event.issueUrl}` : ''}`);
      persist();
    }
    return delivered ? message : null;
  } catch (error) {
    console.warn(`[fix-progress] Progress reporting failed for ${sessionName}: ${error?.message || error}`);
    return null;
  }
}
