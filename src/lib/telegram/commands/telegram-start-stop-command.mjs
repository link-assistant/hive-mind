import { beginProgress, updateProgress } from '../progress.mjs';
import { taskOperation } from '../../sessions/task-operation.mjs';
/**
 * Telegram /start and /stop command implementation
 *
 * This module provides the /start and /stop command functionality for the Telegram bot,
 * allowing chat owners to control whether the bot accepts new tasks in a specific chat.
 *
 * Features:
 * - Per-chat stop state management
 * - Owner-only access control (creator only, not admins)
 * - Graceful stop: existing queue items continue to process
 * - Read-only commands (/help, /limits, /version) remain available when stopped
 * - Write commands (/solve, /hive) are rejected when stopped
 * - `/stop <UUID>` or reply-to-message-with-UUID requests a stop for the
 *   matching isolated solve/hive session via `$ --stop <UUID>` from
 *   link-foundation/start (issue #524).
 * - `/stop <issue-or-pr-url>` (or reply to a message that contains one) looks
 *   the URL up in the in-memory solve queue and either cancels the queued
 *   item or requests a stop for the running isolated session (issue #1780).
 * - `/stop <issue-or-pr-url>` also consults the session-monitor registry of
 *   running detached sessions, so it can interrupt a task that started
 *   immediately (queue empty) and was therefore never left in the queue's
 *   `processing` Map — the case shown in issue #1871's screenshots.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1081
 * @see https://github.com/link-assistant/hive-mind/issues/524
 * @see https://github.com/link-assistant/hive-mind/issues/1780
 * @see https://github.com/link-assistant/hive-mind/issues/1871
 * @see https://github.com/link-foundation/start/issues/112
 */

import { extractSessionIdFromText } from './telegram-log-command.mjs';
import { matchesStopLink, matchesTaskLink, taskLink } from '../../sessions/task-target.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { getTelegramCommandArgumentsText } from '../messages/telegram-command-text.mjs';
import { cleanNonPrintableChars, escapeMarkdown } from '../messages/telegram-markdown.mjs';
// Issue #2166: every reply/edit in this module goes through the one send funnel
// (validated, logged, plain-text fallback) even when a caller does not inject it.
import { queueEdit, terminalEdit } from '../solve/queue-edits.mjs';
import { safeReply as defaultSafeReply, safeEditMessageText as defaultSafeEditMessageText } from '../messages/telegram-safe-reply.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Store stopped chats: Map<chatId, { stoppedAt: Date, stoppedBy: { id, username, firstName }, reason?: string }>
const stoppedChats = new Map();
const stoppedChatListeners = new Set();

export function onStoppedChatsChanged(listener) {
  stoppedChatListeners.add(listener);
  return () => stoppedChatListeners.delete(listener);
}

/** Restore the owner, reason and original stop time before accepting commands. */
export function restoreStoppedChats(entries = {}) {
  for (const [id, entry] of Object.entries(entries)) {
    const chatId = Number(id);
    const stoppedAt = new Date(entry?.stoppedAt);
    if (!Number.isSafeInteger(chatId) || !Number.isFinite(stoppedAt.getTime()) || stoppedChats.has(chatId)) continue;
    const stoppedBy = entry.stoppedBy ? { ...entry.stoppedBy, id: Number(entry.stoppedBy.id) } : null;
    stoppedChats.set(chatId, { stoppedAt, stoppedBy, reason: entry.reason || null });
  }
}

/**
 * Check if a chat is currently stopped
 * @param {number} chatId - The chat ID to check
 * @returns {boolean} True if the chat is stopped
 */
export function isChatStopped(chatId) {
  return stoppedChats.has(chatId);
}

/**
 * Get stop information for a chat
 * @param {number} chatId - The chat ID
 * @returns {Object|null} Stop info or null if not stopped
 */
export function getChatStopInfo(chatId) {
  return stoppedChats.get(chatId) || null;
}

/**
 * Set chat stopped state
 * @param {number} chatId - The chat ID
 * @param {boolean} stopped - Whether to stop or start the chat
 * @param {Object} user - The user who issued the command (for stop)
 * @param {string} [reason] - Optional reason for stopping (only used when stopped=true)
 */
export function setChatStopped(chatId, stopped, user = null, reason = null) {
  if (stopped) {
    stoppedChats.set(chatId, {
      stoppedAt: new Date(),
      stoppedBy: user
        ? {
            id: user.id,
            username: user.username,
            firstName: user.first_name,
          }
        : null,
      reason: reason || null,
    });
  } else if (!stoppedChats.delete(chatId)) return;
  for (const listener of stoppedChatListeners) listener();
}

/**
 * Get all stopped chats (for debugging/admin purposes)
 * @returns {Map} Map of stopped chats
 */
export function getStoppedChats() {
  return stoppedChats;
}

/**
 * Default reason used when no custom reason is provided for /stop
 */
export const DEFAULT_STOP_REASON = 'This bot is currently not accepting new tasks.';

/**
 * Get rejection message for when a command is used on a stopped chat.
 * Matches the style of queue `rejected` mode output for consistency.
 * @param {number} chatId - The chat ID
 * @param {string} commandName - The command that was rejected (e.g., 'Solve', 'Hive')
 * @returns {string} Markdown-formatted rejection message
 */
export function getStoppedChatRejectMessage(chatId, commandName = 'Command') {
  const stopInfo = getChatStopInfo(chatId);
  const reason = stopInfo?.reason || DEFAULT_STOP_REASON;
  // telegram-markdown-ok: commandName is a fixed command label ('Solve', 'Hive', ...)
  return `❌ ${commandName} command rejected.\n\n🚫 Reason: ${escapeMarkdown(reason)}\n\nUse /start to resume (chat owner only).`;
}

/**
 * Extract a session UUID for `/stop`. Priority:
 *   1. UUID outside a URL in the `/stop` message text.
 *   2. UUID in the text/caption of the message being replied to.
 *
 * The `text` argument is the raw `/stop ...` command text. `repliedTo`, when
 * present, is the Telegram message object that the user replied to with `/stop`.
 *
 * @param {string} text
 * @param {Object|null|undefined} repliedTo
 * @returns {{ sessionId: string|null, source: 'argument'|'reply'|null }}
 */
export function extractStopSessionId(text, repliedTo) {
  // Strip the leading `/stop` (or `/stop@botname`) before looking for a UUID,
  // so we don't accidentally match digits inside the command name itself.
  const argText = getTelegramCommandArgumentsText(String(text || ''));
  // Generated repository names can themselves contain UUIDs.
  const sessionIdIn = value => extractSessionIdFromText(value.replace(/https?:\/\/\S+/gi, ''));
  const direct = sessionIdIn(argText);
  if (direct) return { sessionId: direct, source: 'argument' };
  const replyText = repliedTo ? `${repliedTo.text || ''}\n${repliedTo.caption || ''}` : '';
  const fromReply = sessionIdIn(replyText);
  if (fromReply) return { sessionId: fromReply, source: 'reply' };
  return { sessionId: null, source: null };
}

/**
 * Walk arbitrary text and return the first repository, issue or pull-request URL
 * found, or null. Tolerates multiple URLs (returns the first task URL
 * in source order). Uses the same `parseGitHubUrl` validator as the rest of
 * the bot so the result is always a normalized URL string.
 *
 * @param {string} text
 * @returns {string|null}
 */
function findFirstTaskUrl(text) {
  if (!text || typeof text !== 'string') return null;
  for (const rawWord of text.split(/\p{White_Space}+/u)) {
    const word = cleanNonPrintableChars(rawWord);
    if (!word) continue;
    const parsed = taskLink(word.replace(/^[<(`]+|[>)`,]+$/g, ''));
    if (parsed) {
      // Issue #2166: match on what the bot interprets, not on the fragment the
      // user happened to copy along with the link.
      return parsed.canonical || parsed.normalized;
    }
  }
  return null;
}

/**
 * Extract the target of a `/stop` invocation. Returns the most specific
 * target found among the four possible sources, in this priority order:
 *
 *   1. UUID in the `/stop` argument        (kind='uuid', source='argument')
 *   2. UUID in the replied-to message      (kind='uuid', source='reply')
 *   3. Task URL in the `/stop` argument (kind='url',  source='argument')
 *   4. Task URL in the replied-to text  (kind='url',  source='reply')
 *
 * UUIDs win over URLs because UUIDs are globally unique whereas a single
 * issue URL can map to several in-flight requests if the user enqueued the
 * same issue twice. Argument wins over reply because the argument is the
 * more deliberate signal (the user explicitly typed it).
 *
 * @param {string} text - Raw `/stop ...` command text
 * @param {Object|null|undefined} repliedTo - Telegram message object being replied to
 * @returns {{ kind: 'uuid'|'url'|null, value: string|null, source: 'argument'|'reply'|null }}
 * @see https://github.com/link-assistant/hive-mind/issues/1780
 */
export function extractStopTarget(text, repliedTo) {
  const { sessionId, source } = extractStopSessionId(text, repliedTo);
  if (sessionId) return { kind: 'uuid', value: sessionId, source };
  const argText = getTelegramCommandArgumentsText(String(text || ''));
  const replyText = repliedTo ? `${repliedTo.text || ''}\n${repliedTo.caption || ''}` : '';

  const argUrl = findFirstTaskUrl(argText);
  if (argUrl) return { kind: 'url', value: argUrl, source: 'argument' };

  const replyUrl = findFirstTaskUrl(replyText);
  if (replyUrl) return { kind: 'url', value: replyUrl, source: 'reply' };

  return { kind: null, value: null, source: null };
}

// A verified terminal edit is the acknowledgement of /stop.
export async function updateQueueCardForCancellation(item, url, tool, stopperName, { verbose = false } = {}) {
  if (!item || !item.messageInfo || !item.ctx) return false;
  const toolSuffix = tool ? ` from \`${tool}\` queue` : '';
  // Issue #2571: `@anton_poroshin` opened an italic entity that never closed, so
  // Telegram refused the card ("Can't find end of the entity") and it was only
  // updated by the plain-text fallback — one more request in an already busy chat.
  const stopperSuffix = stopperName ? ` by ${escapeMarkdown(stopperName)}` : '';
  const text = `🗑 *Cancelled*\n\n${escapeMarkdown(url)}\n\nRemoved${toolSuffix}${stopperSuffix} via /stop.`;
  const route = { ...item.messageInfo, businessConnectionId: item.ctx.message?.business_connection_id, messageThreadId: item.messageInfo.messageThreadId ?? item.ctx.message?.message_thread_id };
  const updated = await queueEdit(item, () => terminalEdit(item.ctx.telegram, route, text, verbose), true);
  if (updated === true) {
    item.cancelledCardId = route.messageId;
    item.messageInfo = null;
  }
  return updated === true;
}

function sameRoute(ctx, info) {
  if (!info) return true;
  const chat = info.chatId ?? info.messageInfo?.chatId ?? info.ctx?.chat?.id;
  const thread = info.messageThreadId ?? info.messageInfo?.messageThreadId ?? info.ctx?.message?.message_thread_id;
  const business = info.businessConnectionId ?? info.ctx?.message?.business_connection_id;
  return (chat == null || ctx.chat?.id === chat) && (thread ?? 0) === (ctx.message?.message_thread_id ?? 0) && (business ?? null) === (ctx.message?.business_connection_id ?? null);
}
function repliedToTask(info, id) {
  return id != null && [info.messageId, info.replyToMessageId, info.cancelledCardId, info.messageInfo?.messageId, info.ctx?.message?.message_id].includes(id);
}

/**
 * Returns true when the user issuing /stop is the same user who originally
 * requested the targeted task. Mirrors `isTerminalWatchSessionRequester` from
 * /terminal_watch (PR #1779) so the two commands behave consistently.
 *
 * Accepts the requester either from a `SolveQueueItem` (URL flow) or from
 * a tracked session info record (UUID flow).
 *
 * @param {Object} args
 * @param {number|string|null|undefined} args.userId - ctx.from.id of the /stop sender
 * @param {Object|null} [args.queueItem] - matched SolveQueueItem, if any
 * @param {Object|null} [args.sessionInfo] - tracked session info, if any
 * @returns {boolean}
 * @see https://github.com/link-assistant/hive-mind/issues/1783
 */
export function isStopTargetRequester({ userId, queueItem = null, sessionInfo = null } = {}) {
  if (userId === null || userId === undefined) return false;
  const candidates = [queueItem?.requesterUserId, sessionInfo?.requesterUserId];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (String(candidate) === String(userId)) return true;
  }
  return false;
}

/**
 * Registers the /start and /stop command handlers with the bot
 * @param {Object} bot - The Telegraf bot instance
 * @param {Object} options - Options object
 * @param {boolean} options.VERBOSE - Whether to enable verbose logging
 * @param {Function} options.isOldMessage - Function to check if message is old
 * @param {Function} options.isForwardedOrReply - Function to check if message is forwarded/reply
 * @param {Function} options.isGroupChat - Function to check if chat is a group
 * @param {Function} options.isChatAuthorized - Function to check if chat is authorized
 * @param {Function} [options.isTopicAuthorized] - Topic-level authorization fallback
 * @param {Function} [options.buildAuthErrorMessage] - Builds the chat-not-authorized message
 * @param {Function} [options.stopIsolatedSession] - Override for tests; calls `$ --stop <uuid>`
 * @param {Function} [options.getSolveQueue] - Returns the in-memory SolveQueue (for `/stop <url>`).
 *   When omitted, the URL flow degrades gracefully to a "no queue available"
 *   message so unit tests for non-URL paths don't need to construct a queue.
 *   See https://github.com/link-assistant/hive-mind/issues/1780.
 * @param {Function} [options.findRunningSessionByUrl] - Override for tests; looks
 *   the URL up in the session-monitor registry of running detached sessions so
 *   `/stop <url>` can interrupt tasks that started immediately (queue empty) and
 *   were therefore never left in the queue's `processing` Map. When omitted, the
 *   real `findStoppableSessionByUrl` from session-monitor is lazy-imported.
 *   See https://github.com/link-assistant/hive-mind/issues/1871.
 */
export function registerStartStopCommands(bot, options) {
  // Issue #2166: every reply goes through the shared safe-send funnel (pre-send
  // validation, audit log, plain-text fallback). The defaults keep the module
  // usable in isolation (tests) without a bot wired up.
  const { VERBOSE = false, isOldMessage, isForwarded, isForwardedOrReply, isGroupChat, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, getSolveQueue, safeReply = defaultSafeReply, safeEditMessageText = defaultSafeEditMessageText, detachHandler = handler => handler } = options;
  const stopIsolatedSessionImpl = options.stopIsolatedSession || (async (...args) => (await import('../../docker/isolation/index.mjs')).stopIsolatedSession(...args));
  // Issue #1783: look the UUID up in the session monitor so /stop can let the
  // user who started the task stop it (mirrors /terminal_watch from PR #1779).
  // Test stubs can inject getTrackedSessionInfo directly via options.
  // The real session-monitor.getTrackedSessionInfo is sync; we wrap it in an
  // async tolerant helper so tests can pass either a sync or async stub.
  async function lookupTrackedSessionInfo(sessionId) {
    if (typeof options.getTrackedSessionInfo === 'function') {
      return await options.getTrackedSessionInfo(sessionId);
    }
    const mod = await import('../../sessions/monitor/index.mjs');
    return mod.getTrackedSessionInfo(sessionId);
  }

  // Issue #2052: record that this stop was operator-initiated, so the eventual
  // SIGTERM/SIGKILL exit (delivered by `docker stop`) is reported as
  // "🛑 Stopped by user" instead of "out of memory or forced kill (SIGKILL)".
  // Tolerant of a sync or async stub, and never lets a marking failure block
  // the actual stop.
  async function markSessionStopRequestedSafe(sessionId, requestedBy) {
    try {
      if (typeof options.markSessionStopRequested === 'function') {
        return await options.markSessionStopRequested(sessionId, { requestedBy, verbose: VERBOSE });
      }
      const mod = await import('../../sessions/monitor/index.mjs');
      return await mod.markSessionStopRequested(sessionId, { requestedBy, verbose: VERBOSE });
    } catch (error) {
      console.error('[ERROR] /stop: markSessionStopRequested failed:', diagnoseFailure('Task control', error).publicMessage);
      return false;
    }
  }

  // Issue #1871: look a URL up in the session-monitor registry of running
  // detached sessions. A /solve or /codex that started immediately (queue
  // empty) is dispatched straight to an isolation session and removed from the
  // queue's `processing` Map, so the queue lookup alone reports "no task found"
  // for a task that is clearly running. The session monitor still knows the
  // URL → start-command-UUID mapping, which lets /stop <url> recover and
  // interrupt the session. Test stubs can inject findRunningSessionByUrl.
  async function lookupRunningSessionByUrl(url) {
    try {
      if (typeof options.findRunningSessionByUrl === 'function') {
        return await options.findRunningSessionByUrl(url, VERBOSE);
      }
      const mod = await import('../../sessions/monitor/index.mjs');
      return await mod.findStoppableSessionByUrl(url, VERBOSE);
    } catch (error) {
      console.error('[ERROR] /stop: findStoppableSessionByUrl failed:', diagnoseFailure('Task control', error).publicMessage);
      return { unavailable: true };
    }
  }

  /**
   * Validate command context: checks old message, forwarded, group chat, authorized, and owner status.
   * @param {Object} ctx - Telegraf context
   * @param {string} cmdName - Command name for logging (e.g., '/stop', '/start')
   * @param {Object} [opts] - Options
   * @param {boolean} [opts.allowPrivate] - If true, skip group chat check (for /start welcome)
   * @returns {Promise<{valid: boolean, chatId?: number, isPrivate?: boolean}>}
   */
  async function validateOwnerCommand(ctx, cmdName, opts = {}) {
    VERBOSE && console.log(`[VERBOSE] ${cmdName} command received`);
    if (isOldMessage(ctx)) {
      VERBOSE && console.log(`[VERBOSE] ${cmdName} ignored: old message`);
      return { valid: false };
    }
    if (isForwardedOrReply(ctx)) {
      VERBOSE && console.log(`[VERBOSE] ${cmdName} ignored: forwarded or reply`);
      return { valid: false };
    }
    if (!isGroupChat(ctx)) {
      if (opts.allowPrivate) return { valid: false, isPrivate: true };
      VERBOSE && console.log(`[VERBOSE] ${cmdName} ignored: not a group chat`);
      await safeReply(ctx, `❌ The ${cmdName} command only works in group chats.`, { reply_to_message_id: ctx.message.message_id });
      return { valid: false };
    }
    const chatId = ctx.chat.id;
    if (!isChatAuthorized(chatId)) {
      VERBOSE && console.log(`[VERBOSE] ${cmdName} ignored: chat not authorized`);
      await safeReply(ctx, `❌ This chat (ID: ${chatId}) is not authorized to use this bot.`, { reply_to_message_id: ctx.message.message_id });
      return { valid: false };
    }
    try {
      const chatMember = await ctx.telegram.getChatMember(chatId, ctx.from.id);
      if (chatMember.status !== 'creator') {
        VERBOSE && console.log(`[VERBOSE] ${cmdName} ignored: user is not chat owner`);
        await safeReply(ctx, '❌ This command is only available to the chat owner.', { reply_to_message_id: ctx.message.message_id });
        return { valid: false };
      }
    } catch (error) {
      console.error('[ERROR] Failed to check chat member status:', diagnoseFailure('Task control', error).publicMessage);
      await safeReply(ctx, '❌ Failed to verify permissions.', { reply_to_message_id: ctx.message.message_id });
      return { valid: false };
    }
    VERBOSE && console.log(`[VERBOSE] ${cmdName} passed all checks`);
    return { valid: true, chatId };
  }

  /**
   * Authorization check for the /stop UUID and /stop URL flows.
   *
   * In private DMs the user is implicitly authorized. In group chats the user
   * is authorized when EITHER:
   *   - They are the chat creator, OR
   *   - They are the original requester of the task being stopped (the user
   *     who ran the /solve or /hive that produced the queue item / session).
   *
   * This mirrors /terminal_watch and /watch (PR #1779) which already let the
   * task requester act on their own session without requiring chat-owner
   * privileges. See https://github.com/link-assistant/hive-mind/issues/1783.
   *
   * @param {Object} ctx - Telegraf context
   * @param {string} label - Short human-readable label for the variant ('UUID', 'URL')
   * @param {Object} [opts]
   * @param {Object|null} [opts.queueItem] - matched SolveQueueItem, if known
   * @param {Object|null} [opts.sessionInfo] - tracked session info, if known
   * @returns {Promise<boolean>} true when authorized
   */
  async function authorizeTargetedStop(ctx, label, { queueItem = null, sessionInfo = null } = {}) {
    const message = ctx.message;
    const chatId = ctx.chat?.id;
    const chatType = ctx.chat?.type;
    if (!sameRoute(ctx, queueItem) || !sameRoute(ctx, sessionInfo)) {
      await safeReply(ctx, 'No matching task in this chat and topic.', { reply_to_message_id: message.message_id });
      return false;
    }
    if (chatType === 'private') return true;
    if (!isGroupChat(ctx)) {
      await safeReply(ctx, '❌ The /stop command only works in group chats or private chats with the bot.', { reply_to_message_id: message.message_id });
      return false;
    }
    if (!isChatAuthorized(chatId)) {
      if (!isTopicAuthorized || !isTopicAuthorized(ctx)) {
        const errMsg = buildAuthErrorMessage ? buildAuthErrorMessage(ctx) : `❌ This chat (ID: ${chatId}) is not authorized to use this bot.`;
        await safeReply(ctx, errMsg, { reply_to_message_id: message.message_id });
        return false;
      }
    }

    if (isStopTargetRequester({ userId: ctx.from?.id, queueItem, sessionInfo })) {
      VERBOSE && console.log(`[VERBOSE] /stop <${label}> allowed for task requester ${ctx.from?.id}`);
      return true;
    }

    try {
      const member = await ctx.telegram.getChatMember(chatId, ctx.from.id);
      if (!member || member.status !== 'creator') {
        VERBOSE && console.log(`[VERBOSE] /stop <${label}> ignored: user is not chat owner or task requester`);
        await safeReply(ctx, `❌ /stop <${label}> is only available to the chat owner or the user who started this task.`, { reply_to_message_id: message.message_id });
        return false;
      }
    } catch (error) {
      console.error(`[ERROR] /stop <${label}>: getChatMember failed:`, diagnoseFailure('Task control', error).publicMessage);
      await safeReply(ctx, '❌ Failed to verify permissions for /stop.', { reply_to_message_id: message.message_id });
      return false;
    }
    return true;
  }

  /**
   * Request a stop for a running isolated session via `$ --stop <uuid>`.
   * Posts an ack reply, edits it with the result. Used by both the
   * `/stop <UUID>` path (issue #524) and the `/stop <url>` path when the
   * matched queue item is already executing in an isolated session
   * (issue #1780).
   *
   * @param {Object} ctx - Telegraf context
   * @param {string} sessionId - UUID of the session to stop
   */
  async function runStopIsolatedSessionFlow(ctx, sessionId, known) {
    const message = ctx.message;
    let ack;
    const requestedBy = ctx.from?.username ? `@${ctx.from.username}` : ctx.from?.first_name || null;
    let result;
    let track;
    const force = /(?:^|\s)--force(?:\s|$)/.test(message.text);
    try {
      track = known === undefined ? await lookupTrackedSessionInfo(sessionId) : known;
      if (track?.messageId && sameRoute(ctx, track)) ack = { chat: ctx.chat, message_id: track.messageId };
      else if (!track?.isolationBackend || !options.stopTrackedDockerSession) ack = await beginProgress(ctx, `⏹️ Asking session \`${sessionId}\` to stop via \`$ --stop\`…`, { parse_mode: 'Markdown', reply_to_message_id: message.message_id }, safeReply);
      if (track?.isolationBackend && options.stopTrackedDockerSession) {
        // Never put Telegram pacing on the path to the signal. Coalesce
        // fast requests, and let any earlier edit finish before the outcome.
        let timer, progressEdit;
        const progress = (stage, sig) => {
          if (!ack?.message_id) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (track.completionNotifiedAt || track.retainedForResume) return;
            const text = 'Docker stop ' + escapeMarkdown(stage) + (sig ? ' (' + escapeMarkdown(sig) + ')' : '') + '. Checking execution state…';
            progressEdit = Promise.resolve(progressEdit).then(() => terminalEdit(ctx.telegram, track, text, VERBOSE));
          }, 750);
        };
        try {
          result = await options.stopTrackedDockerSession(sessionId, { requestedBy, verbose: VERBOSE, force, signal: options.signal, progress });
        } finally {
          clearTimeout(timer);
          await progressEdit;
        }
      } else {
        result = await stopIsolatedSessionImpl(sessionId, VERBOSE, { force, signal: options.signal });
        if (result.success && (!result.backend || result.delivered)) await markSessionStopRequestedSafe(sessionId, requestedBy);
      }
    } catch (error) {
      result = { success: false, output: '', error: error?.message || String(error) };
    }

    const trimmedOutput = sanitizeCredentialText(result.output || '').trim();
    const trimmedError = sanitizeCredentialText(result.error || '').trim();
    if (!result.success) console.error('[telegram-bot] session_stop_failed', { sessionId, executionUuid: track?.executionUuid, url: sanitizeCredentialText(track?.url || extractStopTarget(message.text, message.reply_to_message).value || ''), tracked: Boolean(track), launchPending: track?.launchPending, error: trimmedError });
    const warning = sanitizeCredentialText(result.warning || '').trim();
    const lines = [];
    if (result.backend === 'docker') {
      const state = result.exited ? (result.delivered ? 'Confirmed stopped' : 'Exited. Stop delivery unconfirmed') : result.state === 'running' ? 'Still running' : escapeMarkdown(result.state || 'unknown');
      lines.push(`Docker session \`${sessionId}\` — ${state}`, `Stop requested${result.delivered ? ', dispatched' : ''}. Stage ${escapeMarkdown(result.stage)}.`);
      if (result.lastActivity) lines.push('Last confirmed activity ' + escapeMarkdown(result.lastActivity));
      if (result.pending) lines.push(result.retry ? 'Retry after identity verification on the next monitor scan.' : 'Check /status. No automatic signal escalation.');
      if (result.exited) lines.push(`Check retained files with /status before /resume ${escapeMarkdown(sessionId)}.`);
    } else if (result.pending && result.interrupted) {
      lines.push(`⏳ Stop pending for session \`${sessionId}\`. Task termination is unconfirmed.`);
    } else if (result.pending) {
      lines.push(`⏳ Stop pending for session \`${sessionId}\`. It will be sent as soon as the execution is registered.`);
    } else if (result.exited) {
      lines.push(`✅ Session \`${sessionId}\` has exited.`);
    } else if (result.success) {
      lines.push(`✅ Stop request sent to session \`${sessionId}\`.`);
      lines.push('');
      lines.push('The session should terminate shortly.');
      if (trimmedOutput) {
        lines.push('');
        lines.push('```');
        lines.push(trimmedOutput.slice(0, 1000));
        lines.push('```');
      }
    } else {
      lines.push(`❌ Failed to stop session \`${sessionId}\`.`);
      if (trimmedError) {
        lines.push('');
        lines.push('```');
        lines.push(trimmedError.slice(0, 1000));
        lines.push('```');
      }
    }
    if (warning) lines.push('', '⚠️', '```', warning.slice(0, 1000), '```');

    if (track?.messageId && ack?.message_id === track.messageId) {
      if (track.completionNotifiedAt || track.retainedForResume) return;
      if (await terminalEdit(ctx.telegram, track, lines.join('\n'), VERBOSE)) return;
      return reply(ctx, lines.join('\n'));
    }
    if (!ack && !result.backend) ack = await beginProgress(ctx, `Stop requested for ${escapeMarkdown(sessionId)}.`, { reply_to_message_id: message.message_id }, safeReply);
    ack ??= { chat: ctx.chat };
    await updateProgress(ctx, ack, lines.join('\n'), { verbose: VERBOSE }, { edit: safeEditMessageText, reply: safeReply });
  }

  /**
   * Find the candidate queue/processing item for a `/stop <url>` request
   * without mutating queue state. Used by the dispatcher to look up the
   * task's requesterUserId for authorization before any cancellation
   * happens (#1783).
   *
   * @param {string} url - Normalized GitHub issue or PR URL
   * @returns {{ action: 'no-queue'|'not-found'|'candidate', item?: Object, queue?: Object }}
   */
  function findQueueCandidateForUrl(url) {
    if (typeof getSolveQueue !== 'function') {
      return { action: 'no-queue' };
    }
    const queue = getSolveQueue({ verbose: VERBOSE });
    const item = queue?.findByUrl?.(url);
    if (!item) return { action: 'not-found' };
    return { action: 'candidate', item, queue };
  }

  /**
   * Resolve a `/stop <url>` request against the in-memory solve queue.
   * Returns an action descriptor that the dispatcher executes.
   *
   * @param {ReturnType<typeof findQueueCandidateForUrl>} candidate - Matched and authorized queue item
   * @returns {{ action: 'no-queue'|'not-found'|'cancel-queued'|'stop-running'|'running-not-isolated', item?: Object, sessionId?: string|null, tool?: string|null }}
   */
  function resolveQueueLookupForUrl(candidate) {
    if (candidate.action !== 'candidate') return candidate;
    const { item, queue } = candidate;

    // Queued items have a defined .id and live in one of the per-tool queues.
    // The cancel(id) call walks every per-tool queue and returns true on hit.
    const cancelled = queue.cancel(item.id);
    if (cancelled) {
      return { action: 'cancel-queued', item, tool: item.tool || null };
    }

    // Not in a per-tool queue → must be in `processing`. If it was started
    // via an isolation backend, item.sessionName is the start-command UUID
    // and we can request a stop for it. Non-isolated runs have a screen name
    // that is not UUID-shaped — we can't safely interrupt those from here.
    const sessionId = item.sessionName && UUID_RE.test(item.sessionName) ? item.sessionName : null;
    if (sessionId) {
      return { action: 'stop-running', item, sessionId, tool: item.tool || null };
    }
    return { action: 'running-not-isolated', item, tool: item.tool || null };
  }

  const notices = new WeakMap();
  const reply = (ctx, text) => safeReply(ctx, text, { parse_mode: 'Markdown', reply_to_message_id: ctx.message.message_id, ...(ctx.message.message_thread_id && { message_thread_id: ctx.message.message_thread_id }), ...(ctx.message.business_connection_id && { business_connection_id: ctx.message.business_connection_id }) });
  function confirmCancellation(ctx, item) {
    if (!notices.has(item))
      notices.set(
        item,
        (async () => {
          if ((await item.cancellationSaved) === false) return reply(ctx, 'Queue entry removed locally. Cancellation storage unconfirmed. Check /status before restarting.');
          const stopperName = ctx.from?.username ? '@' + ctx.from.username : ctx.from?.first_name;
          if (await updateQueueCardForCancellation(item, item.url, item.tool, stopperName, { verbose: VERBOSE })) return;
          const toolLabel = item.tool ? ` from \`${item.tool}\` queue` : '';
          await reply(ctx, `🗑 Removed queued task for ${escapeMarkdown(item.url)}${toolLabel}.`);
        })()
      );
    return notices.get(item);
  }
  async function stopQueueItem(ctx, queue, queueItem, authorized = false) {
    if (!authorized && !(await authorizeTargetedStop(ctx, 'URL', { queueItem }))) return;
    if (notices.has(queueItem)) return notices.get(queueItem);
    if (queue.cancel(queueItem.id)) return confirmCancellation(ctx, queueItem);
    const session = queueItem.sessionName;
    if (UUID_RE.test(session)) {
      const info = await lookupTrackedSessionInfo(session);
      if (info?.queueItemId === queueItem.id && (await authorizeTargetedStop(ctx, 'UUID', { sessionInfo: info }))) return runStopIsolatedSessionFlow(ctx, session, info);
    }
    return reply(ctx, 'Task already starting or completed. Check /status for its session ID.');
  }

  // /stop command. Three modes (checked in this order, before any reply
  // rejection so the queue-card-reply ergonomics from issue #1780 work):
  //   1. `/stop <UUID>` or reply with UUID — request a stop via
  //      `$ --stop <UUID>` (issue #524).
  //   2. `/stop <issue-or-pr-url>` or reply containing that URL — look up
  //      the matching solve queue item; cancel it if queued, forward
  //      a stop if running with isolation (issue #1780).
  //   3. bare `/stop` (optionally with a free-text reason) — pause new task
  //      acceptance for the chat (issue #1081).
  // Only accessible by chat owner (creator) in modes 1, 2 (in groups).
  const handleStopCommand = async ctx => {
    VERBOSE && console.log('[VERBOSE] /stop command received');
    if (isOldMessage(ctx)) {
      VERBOSE && console.log('[VERBOSE] /stop ignored: old message');
      return;
    }
    // Issue #1922: a forwarded /stop (even a targeted `/stop <uuid>`) must never
    // be re-executed. Replies are still allowed because the targeted modes use
    // them on purpose (#524, #1780), so we use the forwarded-only filter here.
    if (isForwarded && isForwarded(ctx)) {
      VERBOSE && console.log('[VERBOSE] /stop ignored: forwarded message');
      return;
    }

    // Detect UUID/URL targets BEFORE the forwarded/reply rejection used by
    // the chat-level stop, because both targeted modes are intentionally
    // delivered as replies (issues #524, #1780).
    const message = ctx.message;
    const repliedTo = message?.reply_to_message || null;
    let target = extractStopTarget(message?.text || '', repliedTo);
    const name = getTelegramCommandArgumentsText(message?.text)
      .replace(/(?:^|\s)--force(?=\s|$)/g, '')
      .trim();
    const queue = getSolveQueue?.();
    const items = [...(queue?.queue || []), ...(queue?.dependencies?.list() || []), ...(queue?.processing?.values() || [])];
    const sessions = options.getActiveSessions?.() || [];
    if (!name && repliedTo?.message_id && options.getActiveSessions) {
      const id = repliedTo.message_id;
      const active = sessions.filter(({ sessionInfo: info }) => sameRoute(ctx, info) && repliedToTask(info, id));
      const queued = items.filter(info => sameRoute(ctx, info) && repliedToTask(info, id) && !active.some(({ sessionInfo }) => sessionInfo.queueItemId === info.id));
      if (active.length + queued.length > 1) return reply(ctx, 'Multiple operations match. Use an exact ID.');
      if (queued.length) return stopQueueItem(ctx, queue, queued[0]);
      if (active.length) {
        const { sessionName, sessionInfo } = active[0];
        if (sessionInfo.completionNotifiedAt || sessionInfo.retainedForResume) return reply(ctx, 'Task already finished.');
        if (!sessionInfo.isolationBackend) return reply(ctx, 'This task is not isolated.');
        if (!(await authorizeTargetedStop(ctx, 'UUID', { sessionInfo }))) return;
        return runStopIsolatedSessionFlow(ctx, sessionInfo.sessionId || sessionName, sessionInfo);
      }
      if (queue?.cancelled?.some(item => sameRoute(ctx, item) && repliedToTask(item, id))) return;
      return reply(ctx, 'No matching task for this message. Use the exact task ID.');
    }
    if (/^[a-z0-9_.-]+$/i.test(name)) {
      const queueItem = items.find(item => item.id === name);
      if (queueItem) return stopQueueItem(ctx, queue, queueItem);
      if (queue?.cancelled?.some(item => item.id === name && sameRoute(ctx, item))) return;
    }
    // A resumed container name may include its root session UUID.
    let namedSession;
    if (name !== target.value && /^[a-z\d][a-z\d_.-]*$/i.test(name)) {
      namedSession = await lookupTrackedSessionInfo(name);
      if (namedSession?.isolationBackend) target = { kind: 'uuid', value: name, source: 'argument' };
    }
    if (!target.kind && (/https?:\/\//i.test(name) || message.text.includes('--force'))) {
      await safeReply(ctx, 'Invalid stop target. Use a session UUID, execution UUID or task URL.');
      return;
    }
    if (target.kind === 'uuid') {
      const sessionId = target.value;
      VERBOSE && console.log(`[VERBOSE] /stop: detected UUID ${sessionId} (source=${target.source})`);
      // Look up the session's owner before auth so the original task requester
      // can /stop their own session in a group even if they aren't the chat
      // creator (#1783). Lookup failures are non-fatal: we fall through to the
      // chat-owner-only check.
      let sessionInfo = null;
      try {
        sessionInfo = target.value === name && namedSession ? namedSession : await lookupTrackedSessionInfo(sessionId);
      } catch (error) {
        console.error('[ERROR] /stop: getTrackedSessionInfo failed:', sessionId, diagnoseFailure('Task lookup', error).publicMessage);
      }
      const ok = await authorizeTargetedStop(ctx, 'UUID', { sessionInfo });
      if (!ok) return;
      await runStopIsolatedSessionFlow(ctx, sessionId, sessionInfo);
      return;
    }

    if (target.kind === 'url') {
      const url = target.value;
      // Shown at the top level of Markdown replies; `url` itself stays raw for lookups.
      const shownUrl = escapeMarkdown(url);
      VERBOSE && console.log(`[VERBOSE] /stop: detected URL ${url} (source=${target.source})`);

      if (options.getActiveSessions) {
        const repository = target.source === 'argument' && taskLink(url)?.type === 'repo';
        const match = info => sameRoute(ctx, info) && (repository ? matchesTaskLink(url, info) : matchesStopLink(url, info));
        const active = sessions.filter(({ sessionInfo: info }) => !info.retainedForResume && !info.completionNotifiedAt && match(info));
        const queued = items.filter(item => match(item) && !active.some(entry => entry.sessionName === item.sessionName || entry.sessionInfo.queueItemId === item.id));
        const matches = [...active.map(({ sessionName, sessionInfo }) => [sessionInfo, sessionInfo.sessionId || sessionName]), ...queued.map(item => [item, item.id])];
        if (!matches.length) return reply(ctx, `No queued or running task found for ${shownUrl} in this topic.`);
        // A repository query containing only non-isolated tasks can
        // explain each refusal without selecting anything to cancel.
        const canStop = queued.length || active.some(({ sessionInfo }) => sessionInfo.isolationBackend);
        if (matches.length > 1 && (!repository || new Set(matches.map(([info]) => taskOperation(info))).size > 1 || new Set(matches.map(([info]) => info.requesterUserId)).size > 1 || (canStop && new Set(matches.map(([info]) => info.url)).size < matches.length))) {
          return reply(ctx, 'Multiple operations or tasks match. Choose one:\n' + matches.map(([info, id]) => escapeMarkdown(taskOperation(info) + ' /stop ' + id)).join('\n'));
        }
        // Authorize the whole selection before any mutation. Remove queued
        // work before a slow graceful stop can free a slot for it.
        for (const [info] of matches) {
          // eslint-disable-next-line no-await-in-loop -- stop at the first denial and send only one refusal
          if (!(await authorizeTargetedStop(ctx, 'URL', { sessionInfo: info }))) return;
        }
        const outcomes = await Promise.allSettled([
          ...queued.map(item => stopQueueItem(ctx, queue, item, true)),
          ...active.map(async ({ sessionName, sessionInfo }) => {
            if (sessionInfo.isolationBackend) return runStopIsolatedSessionFlow(ctx, sessionInfo.sessionId || sessionName, sessionInfo);
            return reply(ctx, `Session \`${sessionName}\` is not isolated and cannot be stopped.`);
          }),
        ]);
        const failures = outcomes.filter(result => result.status === 'rejected').map(result => result.reason);
        if (failures.length) throw new AggregateError(failures, 'One or more task stop requests could not be confirmed');
        return;
      }
      // Look up the queue item AND any running detached session BEFORE auth so
      // we can allow the original task requester to cancel their own task in a
      // group (#1783), regardless of whether the task is still queued or already
      // dispatched to an isolation session (#1871). Neither lookup mutates
      // state — actual cancel/stop happens below after auth has passed.
      const candidate = findQueueCandidateForUrl(url);
      const runningSession = await lookupRunningSessionByUrl(url);
      const ok = await authorizeTargetedStop(ctx, 'URL', { queueItem: candidate.item || null, sessionInfo: runningSession?.sessionInfo || null });
      if (!ok) return;

      // Session lookup and permission checks can outlive the original item.
      // Do not transfer its cancellation to another requester at the same URL.
      const current = findQueueCandidateForUrl(url);
      if (candidate.item !== current.item) return safeReply(ctx, 'The matching task changed. Check the queue and retry /stop with the task ID.', { reply_to_message_id: message.message_id });
      if (runningSession?.unavailable && !current.item) return safeReply(ctx, 'Could not verify running tasks. Retry /stop or use a session UUID.', { reply_to_message_id: message.message_id });
      const lookup = resolveQueueLookupForUrl(current);
      VERBOSE && console.log(`[VERBOSE] /stop: queue lookup for ${url} → ${lookup.action}`);

      // Issue #1871: when the queue has no record of the task (it started
      // immediately and was dispatched to a detached session) but the session
      // monitor still tracks a running isolated session for this URL, forward
      // a stop for its start-command UUID. This is the common case for tasks
      // that begin executing right away with an isolation backend.
      const queueHasTask = lookup.action === 'cancel-queued' || lookup.action === 'stop-running';
      if (!queueHasTask && runningSession?.stoppable && runningSession.sessionId) {
        VERBOSE && console.log(`[VERBOSE] /stop: requesting a stop for tracked session ${runningSession.sessionId} for ${url} (queue action=${lookup.action})`);
        await runStopIsolatedSessionFlow(ctx, runningSession.sessionId);
        return;
      }

      if (lookup.action === 'no-queue') {
        // No solve queue in this context. If the session monitor found a
        // running-but-non-stoppable (non-isolation) session, say so; otherwise
        // fall back to the UUID hint.
        if (runningSession) {
          await safeReply(ctx, `⚠️ Found a running task for ${shownUrl}, but it was not started with an isolation backend, so \`/stop\` cannot request a stop for it.\n\nNext time run it with the default isolation backend or pass \`--isolation docker\` to make this task interruptible via \`/stop\`.`, {
            parse_mode: 'Markdown',
            reply_to_message_id: message.message_id,
          });
          return;
        }
        await safeReply(ctx, `ℹ️ Cannot look up tasks by URL right now (the bot has no solve queue available in this context).\n\nIf you have the session UUID, you can use \`/stop <UUID>\` instead.`, {
          parse_mode: 'Markdown',
          reply_to_message_id: message.message_id,
        });
        return;
      }

      if (lookup.action === 'not-found') {
        if (!runningSession) console.warn('[telegram-bot] session_stop_failed', { url: sanitizeCredentialText(url), tracked: false, error: 'No matching tasks' });
        // The session monitor also had no stoppable session (otherwise we would
        // have requested a stop above). If it tracked a non-isolation session,
        // explain why it can't be stopped; otherwise report not found.
        if (runningSession) {
          await safeReply(ctx, `⚠️ Found a running task for ${shownUrl}, but it was not started with an isolation backend, so \`/stop\` cannot request a stop for it.\n\nNext time run it with the default isolation backend or pass \`--isolation docker\` to make this task interruptible via \`/stop\`.`, {
            parse_mode: 'Markdown',
            reply_to_message_id: message.message_id,
          });
          return;
        }
        await safeReply(ctx, `ℹ️ No queued or running task found for ${shownUrl}.\n\nIf the task is running with an isolation backend, try \`/stop <UUID>\` (the UUID is shown in the bot's session-id message).`, {
          parse_mode: 'Markdown',
          reply_to_message_id: message.message_id,
        });
        return;
      }

      if (lookup.action === 'cancel-queued') {
        VERBOSE && console.log(`[VERBOSE] /stop: cancelled queued item ${lookup.item?.id} for ${url}`);
        return confirmCancellation(ctx, lookup.item);
      }

      if (lookup.action === 'stop-running') {
        VERBOSE && console.log(`[VERBOSE] /stop: requesting a stop for running session ${lookup.sessionId} for ${url}`);
        await runStopIsolatedSessionFlow(ctx, lookup.sessionId);
        return;
      }

      // running-not-isolated: a started, non-isolated screen session. We
      // could shell out to `screen -X -S <name> stuff $'\003'`, but that's
      // brittle and out of scope for #1780. Tell the user how to recover.
      await safeReply(ctx, `⚠️ Found a running task for ${shownUrl}, but it was not started with an isolation backend, so \`/stop\` cannot request a stop for it.\n\nNext time run it with the default isolation backend or pass \`--isolation docker\` to make this task interruptible via \`/stop\`.`, {
        parse_mode: 'Markdown',
        reply_to_message_id: message.message_id,
      });
      return;
    }

    // No UUID or URL — fall through to the chat-level pause flow. That flow
    // rejects forwards/replies on purpose (#1081) so a stray reply doesn't
    // pause the chat.
    if (isForwardedOrReply(ctx)) {
      VERBOSE && console.log('[VERBOSE] /stop ignored: forwarded or reply');
      return;
    }

    const check = await validateOwnerCommand(ctx, '/stop');
    if (!check.valid) return;
    const chatId = check.chatId;

    // Check if already stopped
    if (isChatStopped(chatId)) {
      const stopInfo = getChatStopInfo(chatId);
      const stoppedAtStr = stopInfo?.stoppedAt ? stopInfo.stoppedAt.toISOString() : 'unknown';
      let alreadyStoppedMsg = `ℹ️ Bot is already stopped in this chat.\n\nStopped at: ${stoppedAtStr}`;
      if (stopInfo?.reason) {
        alreadyStoppedMsg += `\nReason: ${escapeMarkdown(stopInfo.reason)}`;
      }
      alreadyStoppedMsg += '\n\nUse /start to resume accepting tasks.';
      await safeReply(ctx, alreadyStoppedMsg, {
        reply_to_message_id: ctx.message.message_id,
      });
      return;
    }

    // Parse optional reason from message text (anything after "/stop ")
    // Supports: /stop reason, /stop "reason", /stop 'reason'
    const messageText = ctx.message.text || '';
    let reason = getTelegramCommandArgumentsText(messageText).trim() || null;
    // Strip surrounding quotes (single or double) from reason
    if (reason && ((reason.startsWith('"') && reason.endsWith('"')) || (reason.startsWith("'") && reason.endsWith("'")))) {
      reason = reason.slice(1, -1).trim() || null;
    }

    if (VERBOSE && reason) {
      console.log(`[VERBOSE] /stop reason: ${reason}`);
    }

    // Set chat as stopped with optional reason
    setChatStopped(chatId, true, ctx.from, reason);

    if (VERBOSE) {
      console.log(`[VERBOSE] Chat ${chatId} is now stopped`);
    }

    let stopMessage = '🛑 *Bot Stopped*\n\n' + 'This bot is now in read-only mode for this chat.\n\n';
    if (reason) {
      stopMessage += `*Reason:* ${escapeMarkdown(reason)}\n\n`;
    }
    stopMessage += '*Disabled commands:*\n' + '• /solve - No new issues will be accepted\n' + '• /hive - No new hive commands will be accepted\n' + '• /merge - No new merge operations will be accepted\n\n' + '*Still available:*\n' + '• /help - Show help\n' + '• /limits - Show usage limits\n' + '• /version - Show version info\n' + '• /start - Resume accepting tasks (owner only)\n\n' + '💡 Any tasks already in queue will continue to process.';

    await safeReply(ctx, stopMessage, {
      parse_mode: 'Markdown',
      reply_to_message_id: ctx.message.message_id,
    });
  };

  // Issue #3206: `$ --stop` waits for the session to stop; telegram-bot.mjs runs it outside the update loop.
  bot.command('stop', detachHandler(handleStopCommand));

  // /start command - resume accepting new tasks in this chat
  // Only accessible by chat owner (creator)
  // Note: This overrides Telegram's default /start behavior, but that's intentional
  // as in group chats we want this to control the bot's task acceptance
  bot.command('start', async ctx => {
    const check = await validateOwnerCommand(ctx, '/start', { allowPrivate: true });
    if (!check.valid) {
      // In private chats, show a welcome message instead
      if (check.isPrivate) {
        VERBOSE && console.log('[VERBOSE] /start in private chat: showing welcome');
        await safeReply(ctx, '👋 *Welcome to SwarmMindBot!*\n\n' + 'This bot helps solve GitHub, GitLab and Bitbucket issues using AI.\n\n' + 'To use this bot:\n' + '1. Add me to a group chat\n' + '2. Make me an admin\n' + '3. Send /solve followed by an issue link\n\n' + 'Use /help in a group chat for more information.', { parse_mode: 'Markdown' });
      }
      return;
    }
    const chatId = check.chatId;

    // Check if already running (not stopped)
    if (!isChatStopped(chatId)) {
      await safeReply(ctx, 'ℹ️ Bot is already accepting tasks in this chat.\n\nUse /help to see available commands.', {
        reply_to_message_id: ctx.message.message_id,
      });
      return;
    }

    // Get stop info for the message
    const stopInfo = getChatStopInfo(chatId);
    const stoppedDuration = stopInfo?.stoppedAt ? Math.round((Date.now() - stopInfo.stoppedAt.getTime()) / 1000) : 0;

    // Clear the stopped state
    setChatStopped(chatId, false);

    if (VERBOSE) {
      console.log(`[VERBOSE] Chat ${chatId} is now started`);
    }

    let durationStr = '';
    if (stoppedDuration > 0) {
      if (stoppedDuration < 60) {
        durationStr = `${stoppedDuration} seconds`;
      } else if (stoppedDuration < 3600) {
        durationStr = `${Math.round(stoppedDuration / 60)} minutes`;
      } else {
        durationStr = `${Math.round(stoppedDuration / 3600)} hours`;
      }
    }

    await safeReply(ctx, '✅ *Bot Started*\n\n' + 'This bot is now accepting tasks in this chat.\n\n' + (durationStr ? `Bot was stopped for ${durationStr}.\n\n` : '') + 'Use /help to see available commands.', {
      parse_mode: 'Markdown',
      reply_to_message_id: ctx.message.message_id,
    });
  });

  return { handleStopCommand };
}
