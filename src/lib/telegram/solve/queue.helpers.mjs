#!/usr/bin/env node
import { taskKey, taskOperation } from '../../sessions/task-operation.mjs';
import { describeStopOutcome } from '../../sessions/stop-outcome.mjs';
import { taskUuidPattern } from '../../cli/tasks/launch-failure.mjs';
import { escapeMarkdown } from '../messages/telegram-markdown.mjs';
import { isFormalAiTask } from '../../formal-ai/sidecar.mjs';
import { parseCloudUrl } from '../../git-hosting/hosts.mjs';

import { processesForTool, readToolProcessSnapshot } from '../../queue/work.mjs';
import { lt } from '../../limits/i18n.mjs';
import { thresholdToPercent } from '../../queue/config.mjs';

// Preserve FIFO within each host. A throttled host cannot consume another
// provider's quota or cause its tasks to be rejected.
export function* hostingQueues(queues) {
  for (const [tool, items] of Object.entries(queues)) {
    const groups = new Map();
    for (const item of items) {
      const provider = parseCloudUrl(item.url)?.provider ?? 'github';
      // A delayed retry has no current admission decision. Local inference
      // must never share a hosted provider's quota rejection.
      const host = item.nextAttemptAt > Date.now() ? 'backoff' : provider + (isFormalAiTask({ args: item.args }) ? '-local' : '');
      if (!groups.has(host)) groups.set(host, []);
      groups.get(host).push(item);
    }
    for (const [key, group] of groups) yield [tool, groups.size === 1 ? items : group, key === 'backoff'];
  }
}

/**
 * Build a clickable, human-readable link to a queued issue/PR for the
 * /queue detailed status (issue #1837).
 *
 * For GitHub issue/PR URLs we render a compact `[owner/repo#number](url)`
 * Markdown link so the list is scannable and clickable. Telegram's legacy
 * Markdown copies a link label verbatim up to `]` and its URL up to `)`, so
 * `_` or `*` in an owner/repo name is safe there. A bare URL is not: at top
 * level `save_visiogetbb` opens an italic entity that never closes and the
 * whole message is rejected (issue #2301). Labels therefore always become a
 * link, and any other URL is escaped for top level.
 *
 * @param {string} url - The issue/PR URL.
 * @returns {string} A Markdown link or escaped bare URL safe for `parse_mode: 'Markdown'`.
 */
export function formatQueueItemLink(url, issue = null, pull = null) {
  if (pull && pull !== url && pull !== issue) return formatQueueItemLink(url, issue) + ' · ' + formatQueueItemLink(pull);
  if (issue && issue !== url) return formatQueueItemLink(issue) + ' · ' + formatQueueItemLink(url);
  if (!url || typeof url !== 'string') return String(url ?? '');
  const cloud = parseCloudUrl(url);
  if (cloud?.valid && cloud.repo) return `[${cloud.hostname}/${cloud.owner}/${cloud.repo}${cloud.number ? '#' + cloud.number : ''}](${cloud.canonical})`;
  const match = url.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/(?:issues|pull)\/(\d+)/i);
  if (match && !/[\])]/.test(url)) {
    const [, owner, repo, number] = match;
    return `[${owner}/${repo}#${number}](${url})`;
  }
  // Issue #2823: a bare repository URL (`/codex https://github.com/owner/repo`)
  // was shown as a long raw URL next to compact issue/PR links. Render it as
  // `[owner/repo](url)` too.
  const repoMatch = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?\/?(?:[?#].*)?$/i);
  if (repoMatch && !/[\])]/.test(url)) {
    const [, owner, repo] = repoMatch;
    return `[${owner}/${repo}](${url})`;
  }
  return escapeTopLevelMarkdown(url);
}

// Escape the four characters legacy Markdown treats as entity openers at top level.
// `\` itself is deliberately not escaped: legacy Markdown only treats it as an
// escape before `_`, `*`, `` ` `` or `[`, so any other `\` is shown as is and a
// `\\` would be shown doubled (experiments/issue-2301-codeql/backslash-escaping.mjs).
// CodeQL's js/incomplete-sanitization assumes `\` always escapes, which holds for
// MarkdownV2 but not for this legacy dialect, so the prefix is added per match.
function escapeTopLevelMarkdown(text) {
  return String(text).replace(/[_*`[]/g, entityOpener => `\\${entityOpener}`);
}

/**
 * Render a history section (Completed / Failed) for the detailed queue status
 * as a clickable list, most-recent-first, capped at `max` items with a
 * "... and N more" line (issue #1837).
 *
 * @param {object} opts
 * @param {Array} opts.items - History items (each with `url`, optional `error`).
 * @param {string} opts.emoji - Leading emoji for each row (e.g. '✅' or '❌').
 * @param {string} opts.label - Localized section heading.
 * @param {number} opts.max - Maximum items to list before collapsing.
 * @param {string|null} opts.locale - Locale for the "and N more" label.
 * @param {boolean} [opts.withError] - Append `— error` when the item failed.
 * @returns {string} The formatted section (empty string when no items).
 */
export function formatQueueHistorySection({ items, emoji, label, max, locale, withError = false, indent = '' }) {
  if (!items || items.length === 0) return '';
  let section = `${indent}*${label}* (${items.length}):\n`;
  for (const item of [...items].reverse().slice(0, max)) {
    // Issue #3215: a solve that finished without changes is listed as done, but not as a success.
    const noChanges = item.sessionOutcome?.noChanges === true;
    const unconfirmed = item.sessionOutcome?.unconfirmed === true;
    section += `${indent}  ${noChanges || unconfirmed ? '⚠️' : emoji} ${formatQueueItemLink(item.url, item.resolvedIssueUrl || item.urlContext?.resolvedIssueUrl, item.resolvedPullRequestUrl)}${taskOperation(item) === 'solve' ? '' : ' · ' + taskOperation(item)}`;
    if (withError && item.error) section += ` — ${escapeTopLevelMarkdown(item.error)}`;
    else if (unconfirmed) section += ` — ${escapeTopLevelMarkdown(lt('queue_exit_unconfirmed', {}, { locale }))}`;
    else if (noChanges) section += ` — ${escapeTopLevelMarkdown(lt('queue_no_changes', {}, { locale }))}`;
    if (withError && item.sessionName) section += ` (\`${item.sessionName.replace(/[\r\n`]/g, '')}\`)`;
    if (withError && item.executionUuid !== item.sessionName && taskUuidPattern.test(item.executionUuid)) section += ' (`' + item.executionUuid + '`)';
    section += '\n';
  }
  if (items.length > max) {
    section += `${indent}    ... ${lt('queue_and_more', { count: items.length - max }, { locale })}\n`;
  }
  return section;
}

/**
 * Normalize an issue/PR URL for de-duplication: drop a trailing slash, drop any
 * `#fragment`, and lowercase. Two URLs that point at the same issue/PR collapse
 * to the same key so an item that is both in the queue's in-memory `processing`
 * Map and in the tracked-session list is listed only once (issue #1837).
 *
 * @param {string} url
 * @returns {string}
 */
export function normalizeQueueUrl(url) {
  return typeof url === 'string' ? url.replace(/\/+$/, '').replace(/#.*$/, '').toLowerCase() : '';
}

/**
 * Build the list of tasks a tool is actively *executing* for the detailed queue
 * status, by merging the queue's in-memory `processing` items with the
 * externally-tracked running sessions (detached screen/isolation work),
 * de-duplicated by issue/PR URL.
 *
 * This is the fix for the follow-up on issue #1837: once a task is dispatched to
 * a detached session the queue's own `processing` Map is emptied, so the running
 * task — although still counted via `pgrep`/`$ --status` — was never listed.
 * Pulling the tracked running sessions in here makes executing tasks show up as
 * clickable links again.
 *
 * @param {object} opts
 * @param {Iterable} [opts.processingItems] - `this.processing.values()` (each with `tool`, `url`, `status`, `getWaitTime()`).
 * @param {Array} [opts.sessionItems] - Tracked running sessions (`{url, tool, startTime, rootStartTime, recoveries, status}`).
 * @param {string} opts.tool - Tool key to filter by.
 * @param {number} [opts.now] - Current epoch ms (injectable for tests).
 * @param {boolean} [opts.byExecution] - Preserve already-reconciled execution identities.
 * @returns {Array<{url: string, queueStatus: (string|null), waitMs: number, recoveries?: number}>}
 */
export function collectExecutingItems({ processingItems = [], sessionItems = [], tool, now = Date.now(), byExecution = false }) {
  const byKey = new Map();

  for (const item of processingItems) {
    if (item.tool !== tool) continue;
    const key = taskKey(item.url, taskOperation(item)) || item.id;
    byKey.set(key, {
      url: item.url,
      ...linkedIssue(item),
      queueStatus: item.status || null,
      waitMs: typeof item.getWaitTime === 'function' ? item.getWaitTime() : 0,
    });
  }

  for (const session of sessionItems) {
    if ((session.tool || 'claude') !== tool) continue;
    if (!session.url && !session.pid && !(byExecution && session.sessionName)) continue;
    const identity = session.sessionName || session.id || (session.pid ? `pid:${session.pid}` : null);
    const key = (byExecution && identity) || taskKey(session.url, taskOperation(session)) || identity;
    if (key && byKey.has(key)) continue; // already represented by an in-memory item
    // Issue #2408: a recovery session counts from when the work started.
    const since = session.pausedAt || session.rootStartTime || session.startTime || session.startedAt || session.createdAt;
    const startMs = since ? new Date(since).getTime() : null;
    byKey.set(key || session.sessionName, {
      url: session.url || `${tool} (${session.pid ? `PID ${session.pid}` : session.sessionName})`,
      // Tracked sessions report a backend status (e.g. 'executing'); fall back to
      // the generic "processing" label rendered by formatQueueProcessingItems.
      ...linkedIssue(session),
      queueStatus: null,
      ...(session.progress?.phase && { progress: session.progress }),
      waitMs: startMs && !Number.isNaN(startMs) ? Math.max(0, now - startMs) : 0,
      ...(session.status === 'paused' ? { paused: true } : {}),
      recoveries: Number.isFinite(session.recoveries) ? session.recoveries : 0,
    });
  }

  return [...byKey.values()];
}

/**
 * Render the per-tool "executing" lines for the detailed queue status as a
 * compact, de-duplicated list (issue #1891):
 *
 *   `• owner/repo#number (▶️ 2h 14m 16s)`
 *
 * The ▶️ emoji replaces the repeated literal "processing" status word that
 * appeared on every line in the old format. Items are listed in full by
 * default; pass a finite `max` to cap them with a localized "... and N more"
 * line.
 *
 * @param {object} opts
 * @param {Array} opts.items - Output of {@link collectExecutingItems}.
 * @param {number} [opts.max=Infinity] - Maximum items before collapsing.
 * @param {string|null} opts.locale - Locale for labels/durations.
 * @param {string} [opts.label] - Optional sub-list heading (e.g. "Processing").
 *   When set, a `  *Label* (count):` header is rendered above the items so each
 *   status gets its own clearly-labeled list (issue #1891 follow-up).
 * @returns {string} The formatted lines (empty string when no items).
 */
export function formatQueueExecutingItems({ items, max = Infinity, locale, label }) {
  if (!items || items.length === 0) return '';
  // Items nest one level under their section label when labeled (issue #1891).
  const itemIndent = label ? '    ' : '  ';
  let out = label ? `  *${label}* (${items.length}):\n` : '';
  for (const item of items.slice(0, max)) {
    // Issue #2408: `🔁 N` marks work that was automatically recovered N times.
    const recovered = item.recoveries > 0 ? `, 🔁 ${item.recoveries}` : '';
    out += `${itemIndent}• ${formatQueueItemLink(item.url, item.resolvedIssueUrl || item.urlContext?.resolvedIssueUrl, item.resolvedPullRequestUrl)}${taskOperation(item) === 'solve' ? '' : ' · ' + taskOperation(item)} (${item.paused ? '⏸' : item.progress?.header || (item.progress?.waiting ? '⏳' : '▶️')} ${formatDuration(item.waitMs, { locale })}${recovered})\n`;
  }
  if (items.length > max) {
    out += `${itemIndent}  ... ${lt('queue_and_more', { count: items.length - max }, { locale })}\n`;
  }
  return out;
}

/**
 * Backwards-compatible alias for {@link formatQueueExecutingItems}.
 * @deprecated Use {@link formatQueueExecutingItems}.
 */
export const formatQueueProcessingItems = formatQueueExecutingItems;

/**
 * Group queue history items (completed/failed) by their `tool` key so each tool
 * queue can render its own Completed/Failed list (issue #1891 follow-up).
 *
 * @param {Array<{tool?: string}>} items
 * @returns {Object<string, Array>} Map of tool key → items.
 */
export function groupQueueItemsByTool(items) {
  const byTool = {};
  for (const item of items || []) {
    const tool = item.tool || 'claude';
    (byTool[tool] ||= []).push(item);
  }
  return byTool;
}

/**
 * When a history item ended, for ordering merged history lists oldest-first
 * (the renderers reverse them to most-recent-first). Items without any
 * timestamp sort as 0, and the stable sort keeps their original order.
 *
 * @param {object} item
 * @returns {number} Epoch ms, or 0 when unknown.
 */
function historyItemTime(item) {
  const value = item?.sessionOutcome?.finishedAt || item?.startedAt || item?.createdAt || null;
  const ms = value ? new Date(value).getTime() : 0;
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Describe why a launched session failed, for the `❌ link — reason` row
 * (issue #2823): the signal for a kill, otherwise the exit code, otherwise the
 * backend status.
 *
 * @param {{exitCode?: (number|null), status?: (string|null), signal?: (string|null)}} outcome
 * @param {string|null} [locale]
 * @returns {string}
 */
export function formatQueueSessionFailure(outcome, locale = null) {
  if (!outcome) return '';
  const exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
  const exitText = exitCode !== null ? lt('queue_exit_code', { code: exitCode }, { locale }) : null;
  if (outcome.stopOutcome) return [exitText, describeStopOutcome(outcome.stopOutcome)].filter(Boolean).join(' · ');
  if (outcome.signal) return exitText ? `${outcome.signal} (${exitText})` : outcome.signal;
  if (exitText) return exitText;
  return outcome.status ? String(outcome.status) : lt('queue_failed', {}, { locale });
}

/**
 * Split one tool's queue history into what is really Completed and what really
 * Failed (issue #2823).
 *
 * `SolveQueue.completed` records successful *launches*: an item lands there as
 * soon as its detached session starts. Listing it as "Completed" while the same
 * task is still listed under "Processing" is a false positive, and a session
 * that later exits with a failure was never shown under "Failed" (a false
 * negative). The rules:
 *
 * - a launched item whose session has not reported an outcome yet and whose
 *   URL is still executing is shown only under Processing;
 * - a launched item whose session finished with a failure moves to Failed,
 *   with the failure reason as its error;
 * - every other launched item (finished successfully, or with no known
 *   outcome and no longer executing) stays in Completed;
 * - launch failures (`SolveQueue.failed`) stay in Failed.
 *
 * @param {object} opts
 * @param {Array} [opts.completed] - Launched items for one tool.
 * @param {Array} [opts.failed] - Launch failures for one tool.
 * @param {Array<{url: string}>} [opts.executing] - Output of {@link collectExecutingItems}.
 * @param {string|null} [opts.locale] - Locale for failure reasons.
 * @returns {{completed: Array, failed: Array, executingHidden: Array}}
 */
export function partitionQueueHistory({ completed = [], failed = [], executing = [], locale = null } = {}) {
  const executingKeys = new Set(executing.map(item => taskKey(item.url, taskOperation(item))).filter(Boolean));
  const done = [];
  const failedAfterLaunch = [];
  const executingHidden = [];
  for (const item of completed) {
    const outcome = item.sessionOutcome || null;
    if (!outcome && executingKeys.has(taskKey(item.url, taskOperation(item)))) {
      executingHidden.push(item);
    } else if (outcome?.failed) {
      failedAfterLaunch.push({ ...linkedIssue(item), sessionName: item.sessionName, executionUuid: item.executionUuid, url: item.url, urlContext: item.urlContext, tool: item.tool, createdAt: item.createdAt, startedAt: item.startedAt, sessionOutcome: outcome, error: formatQueueSessionFailure(outcome, locale) });
    } else {
      done.push(item);
    }
  }
  const allFailed = failedAfterLaunch.length ? [...failed, ...failedAfterLaunch].sort((a, b) => historyItemTime(a) - historyItemTime(b)) : [...failed];
  return { completed: done, failed: allFailed, executingHidden };
}

/**
 * Render one tool queue's block for the detailed status as a set of *separate,
 * individually-labeled lists* — Processing, Pending, Completed, Failed — instead
 * of one merged bullet list (issue #1891 follow-up). Empty lists are omitted.
 *
 * @param {object} opts
 * @param {string} opts.tool - Tool key (header label).
 * @param {Array} opts.executing - Output of {@link collectExecutingItems}.
 * @param {Array} opts.pendingItems - `{url, waitMs, waitingReason}` per pending item.
 * @param {Array} opts.completed - Completed history items for this tool.
 * @param {Array} opts.failed - Failed history items for this tool.
 * @param {object} opts.labels - Localized labels (`pendingLower`, `processingLower`,
 *   `pending`, `processing`, `completed`, `failed`).
 * @param {number} opts.max - Max history items before the "… and N more" collapse.
 * @param {string|null} opts.locale - Locale for labels/durations.
 * @returns {string} The formatted block (with a trailing blank line).
 */
export function formatQueueToolSection({ tool, executing, paused = [], pendingItems, completed, failed, labels, max, locale }) {
  let block = `*${tool}*\n`;

  // Processing list.
  block += formatQueueExecutingItems({ items: executing.filter(item => !item.progress?.waiting), locale, label: labels.processing });
  block += formatQueueExecutingItems({ items: executing.filter(item => item.progress?.waiting), locale, label: labels.waiting || '⏳' });
  block += formatQueueExecutingItems({ items: paused, locale, label: labels.paused });

  // Pending list + the shared waiting reason once (when all items agree on it).
  block += formatQueuePendingItems({ items: pendingItems, locale, label: labels.pending });
  const distinctReasons = [...new Set(pendingItems.map(item => !item.retryReason && item.waitingReason).filter(Boolean))];
  if (distinctReasons.length === 1) {
    block += `    ⏳ ${distinctReasons[0].replace(/\n+/g, '; ')}\n`;
  }

  // Completed / Failed lists for this tool (most-recent-first, capped), indented
  // so the label sits under the tool header and items under it.
  block += formatQueueHistorySection({ items: completed, emoji: '✅', label: labels.completed, max, locale, indent: '  ' });
  block += formatQueueHistorySection({ items: failed, emoji: '❌', label: labels.failed, max, locale, withError: true, indent: '  ' });

  return `${block}\n`;
}

/**
 * Render the per-tool "pending/waiting" lines for the detailed queue status as a
 * compact list (issue #1891):
 *
 *   `• owner/repo#number (⏳ 5m 2s)`
 *
 * Startup retries carry individual deadlines. Other waiting reasons are almost
 * always identical across pending items, so the caller shows it once for the
 * whole tool instead of repeating it on every line.
 *
 * @param {object} opts
 * @param {Array<{url: string, waitMs: number}>} opts.items - Pending items.
 * @param {number} [opts.max=Infinity] - Maximum items before collapsing.
 * @param {string|null} opts.locale - Locale for labels/durations.
 * @param {string} [opts.label] - Optional sub-list heading (e.g. "Pending").
 *   When set, a `  *Label* (count):` header is rendered above the items so each
 *   status gets its own clearly-labeled list (issue #1891 follow-up).
 * @returns {string} The formatted lines (empty string when no items).
 */
export function formatQueuePendingItems({ items, max = Infinity, locale, label }) {
  if (!items || items.length === 0) return '';
  // Items nest one level under their section label when labeled (issue #1891).
  const itemIndent = label ? '    ' : '  ';
  let out = label ? `  *${label}* (${items.length}):\n` : '';
  for (const item of items.slice(0, max)) {
    out += `${itemIndent}• ${formatQueueItemLink(item.url, item.resolvedIssueUrl || item.urlContext?.resolvedIssueUrl, item.resolvedPullRequestUrl)}${taskOperation(item) === 'solve' ? '' : ' · ' + taskOperation(item)} (⏳ ${formatDuration(item.waitMs, { locale })})\n`;
    if (taskUuidPattern.test(item.sessionName)) out += itemIndent + '  `' + item.sessionName + '`\n';
    if (item.retryReason) out += `${itemIndent}  ⏳ ${escapeMarkdown(item.retryReason)}\n`;
  }
  if (items.length > max) {
    out += `${itemIndent}  ... ${lt('queue_and_more', { count: items.length - max }, { locale })}\n`;
  }
  return out;
}

/**
 * Lazy wrapper around session-monitor's `getRunningSessionItems` so the queue
 * can list executing detached sessions without a static import (mirrors how the
 * queue lazily loads isolation-session counts). Returns an empty list on error
 * so the detailed status still renders (issue #1837).
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array>}
 */
export async function getRunningSessionItems(verbose = false) {
  try {
    const { getRunningSessionItems: impl } = await import('../../sessions/monitor/index.mjs');
    return await impl(verbose);
  } catch {
    if (verbose) {
      console.error('[VERBOSE] /queue error getting running session items');
    }
    return [];
  }
}

/**
 * Count foreground CLI jobs, collapsing wrappers and excluding idle services.
 * @param {string} processName - Process name to search for (e.g., 'claude', 'agent', 'codex', 'gemini')
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningProcesses(processName, verbose = false, options = {}) {
  return processesForTool(await readToolProcessSnapshot(verbose, options), processName);
}

/**
 * Count running claude processes.
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningClaudeProcesses(verbose = false) {
  return getRunningProcesses('claude', verbose);
}

/**
 * Count running agent processes.
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningAgentProcesses(verbose = false) {
  return getRunningProcesses('agent', verbose);
}

/**
 * Count running codex processes.
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningCodexProcesses(verbose = false) {
  return getRunningProcesses('codex', verbose);
}

/**
 * Count running qwen processes.
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningQwenProcesses(verbose = false) {
  return getRunningProcesses('qwen', verbose);
}

/**
 * Count running gemini processes.
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, processes: string[]}>}
 */
export async function getRunningGeminiProcesses(verbose = false) {
  return getRunningProcesses('gemini', verbose);
}

/**
 * Format a threshold as percentage for display.
 * @param {number} ratio - Ratio (0.0 - 1.0)
 * @returns {string} Formatted percentage
 */
export function formatThresholdPercent(ratio) {
  return `${thresholdToPercent(ratio)}%`;
}

/**
 * Format milliseconds into human-readable duration.
 * Shows days, hours, minutes, and seconds as appropriate.
 * Examples: "5h 43m 23s", "2m 15s", "45s", "1d 3h 12m 5s"
 *
 * @param {number} ms - Duration in milliseconds
 * @returns {string} Human-readable duration
 * @see https://github.com/link-assistant/hive-mind/issues/1267
 */
export function formatDuration(ms, options = {}) {
  if (ms < 0) ms = 0;
  const locale = typeof options === 'string' ? options : options?.locale || null;

  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const labels =
    locale && locale !== 'en'
      ? {
          day: lt('duration_day_short', {}, { locale }),
          hour: lt('duration_hour_short', {}, { locale }),
          minute: lt('duration_minute_short', {}, { locale }),
          second: lt('duration_second_short', {}, { locale }),
        }
      : {
          day: 'd',
          hour: 'h',
          minute: 'm',
          second: 's',
        };

  const parts = [];
  if (days > 0) parts.push(`${days}${locale && locale !== 'en' ? ' ' : ''}${labels.day}`);
  if (hours > 0) parts.push(`${hours}${locale && locale !== 'en' ? ' ' : ''}${labels.hour}`);
  if (minutes > 0) parts.push(`${minutes}${locale && locale !== 'en' ? ' ' : ''}${labels.minute}`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}${locale && locale !== 'en' ? ' ' : ''}${labels.second}`);

  return parts.join(' ');
}

/**
 * Generate human-readable waiting reason based on threshold violation.
 * @param {string} metric - The metric name (ram, cpu, disk, etc.)
 * @param {number} currentValue - Current value (as percentage 0-100)
 * @param {number} threshold - Threshold ratio (0.0 - 1.0)
 * @returns {string} Human-readable reason
 */
export function formatWaitingReason(metric, currentValue, threshold, options = {}) {
  const locale = typeof options === 'string' ? options : options?.locale || null;
  const thresholdPercent = formatThresholdPercent(threshold);
  const currentPercent = Math.round(currentValue * 10) / 10;
  const params = { currentPercent, thresholdPercent, metric };

  if (metric === 'antigravity_5_hour_session' || metric === 'antigravity_weekly') {
    return lt(`reason_${metric}`, params, { locale });
  }
  if (locale && locale !== 'en') {
    switch (metric) {
      case 'ram':
        return lt('reason_ram_usage', params, { locale });
      case 'cpu':
        return lt('reason_cpu_usage', params, { locale });
      case 'disk':
        return lt('reason_disk_usage', params, { locale });
      case 'claude_5_hour_session':
        return lt('reason_claude_5_hour_session', params, { locale });
      case 'claude_weekly':
        return lt('reason_claude_weekly', params, { locale });
      case 'codex_5_hour_session':
        return lt('reason_codex_5_hour_session', params, { locale });
      case 'codex_weekly':
        return lt('reason_codex_weekly', params, { locale });
      case 'github':
        return lt('reason_github_api', params, { locale });
      case 'min_interval':
        return lt('reason_min_interval', params, { locale });
      case 'claude_running':
        return lt('reason_claude_running', params, { locale });
      case 'codex_running':
        return lt('reason_codex_running', params, { locale });
      case 'qwen_running':
        return lt('reason_qwen_running', params, { locale });
      case 'gemini_running':
        return lt('reason_gemini_running', params, { locale });
      default:
        return lt('reason_threshold_exceeded', params, { locale });
    }
  }

  switch (metric) {
    case 'ram':
      return `RAM usage is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'cpu':
      return `CPU usage is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'disk':
      return `Disk usage is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'claude_5_hour_session':
      return `Claude 5 hour session limit is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'claude_weekly':
      return `Claude weekly limit is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'codex_5_hour_session':
      return `Codex 5 hour session limit is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'codex_weekly':
      return `Codex weekly limit is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'github':
      return `GitHub API usage is ${currentPercent}% (threshold: ${thresholdPercent})`;
    case 'min_interval':
      return 'Minimum interval between commands not reached';
    case 'claude_running':
      return 'Claude process is already running';
    case 'codex_running':
      return 'Codex process is already running';
    case 'qwen_running':
      return 'Qwen Code process is already running';
    case 'gemini_running':
      return 'Gemini CLI process is already running';
    default:
      return `${metric} threshold exceeded`;
  }
}

/**
 * Report the dequeue decision across all tool queues for a SolveQueue.
 *
 * Provides the observability that issue #2051 needs to confirm whether a
 * long-waiting task is blocked legitimately (limits/resources/pacing) or by an
 * ordering defect:
 * - In verbose mode: prints a per-tool head snapshot (age + startable +
 *   blocking reasons) and the selected item each cycle.
 * - Always-on: emits a concise "FIFO queue-jump" line whenever the
 *   globally-oldest queued head is skipped in favor of a younger startable head,
 *   naming the older task and the exact reason it is blocked. Deduplicated by
 *   (task id + block reasons) so a persistently-blocked task is only reported
 *   when its situation changes.
 *
 * @param {Object} queue - SolveQueue-like instance (uses verbose, log, recordThrottle, stats).
 * @param {Array<{tool: string, item: Object, ageMs: number, startable: boolean, blockReasons: string[]}>} headDiagnostics
 * @param {{item: Object, tool: string}|undefined} selected
 * @see https://github.com/link-assistant/hive-mind/issues/2051
 */
export function reportDequeueDecision(queue, headDiagnostics, selected) {
  if (!headDiagnostics || headDiagnostics.length === 0) return;

  if (queue.verbose) {
    queue.log('Dequeue decision (global FIFO across tool queues):');
    for (const d of headDiagnostics) {
      const detail = d.startable ? 'STARTABLE' : `blocked by [${d.blockReasons.join('; ') || 'unknown'}]`;
      queue.log(`  ${d.tool}: waited ${formatDuration(d.ageMs)} - ${detail}`);
    }
    queue.log(selected ? `  -> selected ${selected.tool} (${selected.item.url})` : '  -> nothing startable this cycle');
  }

  if (!selected) return;

  // Identify the globally-oldest queued head regardless of startability.
  const oldest = headDiagnostics.reduce((a, b) => (a.item.createdAt <= b.item.createdAt ? a : b));
  if (oldest.item.id === selected.item.id) return; // Strict FIFO honored - nothing to report.

  const waitedMs = Date.now() - oldest.item.createdAt;
  const blockedBy = oldest.blockReasons.join('; ') || 'unknown';
  queue.recordThrottle('fifo_queue_jump');
  queue.stats.lastQueueJump = {
    skippedTool: oldest.tool,
    skippedUrl: oldest.item.url,
    waitedMs,
    blockedBy: oldest.blockReasons,
    startedTool: selected.tool,
    startedUrl: selected.item.url,
  };

  // Deduplicate the always-on notice so a persistently-blocked task does not
  // spam the log on every poll; only report when the reason changes.
  const signature = `${oldest.item.id}|${blockedBy}`;
  if (queue._lastQueueJumpSignature !== signature) {
    queue._lastQueueJumpSignature = signature;
    console.log(`[solve_queue] FIFO queue-jump: ${selected.tool} task started ahead of an older ${oldest.tool} task waiting ${formatDuration(waitedMs)} (${oldest.item.url}) — older task blocked by: ${blockedBy}`);
  }
}

/**
 * Hydrate SolveQueue.failed from persisted `launch-failed` audit events
 * so `/queue` preserves pre-container launch failures across bot restarts.
 */
export function hydrateFailedQueueItems({ queue, events, SolveQueueItemClass, isQueued }) {
  if (!queue || !Array.isArray(events) || events.length === 0) return 0;
  const requests = new Set(queue.failed.map(item => item.id));
  const executions = new Set(queue.failed.map(item => item.executionUuid));
  const sessions = new Set(queue.failed.map(item => item.sessionName));
  let added = 0;
  for (const event of events) {
    if (!event?.sessionName || (event.cleanup && !(event.exitCode > 0))) continue;
    if (event.queueItemId ? requests.has(event.queueItemId) : event.executionUuid ? executions.has(event.executionUuid) : sessions.has(event.sessionName)) continue;
    if (event.queueItemId && isQueued?.(event.queueItemId)) continue;
    const item = new SolveQueueItemClass({ id: event.queueItemId, url: event.url || event.sessionName, tool: event.tool || 'claude' });
    item.sessionName = event.sessionName;
    item.historical = true;
    item.executionUuid = event.executionUuid;
    Object.assign(item, linkedIssue(event));
    item.setFailed(event.reason || 'launch-failed');
    if (Number.isInteger(event.exitCode)) item.sessionOutcome = { ...(event.stopOutcome && { stopOutcome: event.stopOutcome }), failed: true, exitCode: event.exitCode, status: event.status, sessionName: event.sessionName, finishedAt: event.ts ? new Date(event.ts) : null };
    if ((event.stopOutcome || event.cleanup) && item.sessionOutcome) item.error = formatQueueSessionFailure(item.sessionOutcome);
    const finishedAt = event.ts ? Date.parse(event.ts) : NaN;
    if (Number.isFinite(finishedAt)) item.completedAt = finishedAt;
    queue.failed.push(item);
    requests.add(item.id);
    executions.add(event.executionUuid);
    sessions.add(event.sessionName);
    queue.stats.totalFailed = (queue.stats.totalFailed || 0) + 1;
    added += 1;
  }
  while (queue.failed.length > 100) queue.failed.shift();
  if (added > 0 && typeof queue.reconcileDependencies === 'function') queue.reconcileDependencies();
  return added;
}

export function linkedIssue(item) {
  const resolvedIssueUrl = item.resolvedIssueUrl || item.urlContext?.resolvedIssueUrl;
  const operation = taskOperation(item);
  return { ...(operation !== 'solve' && { operation }), ...(resolvedIssueUrl && { resolvedIssueUrl }), ...(item.resolvedPullRequestUrl && { resolvedPullRequestUrl: item.resolvedPullRequestUrl }) };
}
