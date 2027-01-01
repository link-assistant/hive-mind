/**
 * Telegram /terminal_watch command.
 *
 * Watches the text log reported by `$ --status <uuid>` and edits a separate
 * Telegram message with the latest terminal-sized snapshot.
 */

import fs from 'fs/promises';
import { withTarget } from '../../git-hosting/context.mjs';
import { extractSessionIdFromText, decideLogDestination, resolveLogPath } from './telegram-log-command.mjs';
import { readLogTailText } from '../../logging/bounded-read.mjs';
import { parseSessionExitFooter } from '../../docker/isolation/index.mjs';
import { safeReply, safeSendMessage, safeEditMessageText, isTelegramMessageNotModifiedError } from '../messages/telegram-safe-reply.mjs';
import { classifyExitStatus, isFailureSessionStatus } from '../../sessions/status.mjs';
import { parseCommandArgs } from '../solve/command.mjs';

const DEFAULT_WIDTH = 120;
const DEFAULT_HEIGHT = 25;
const DEFAULT_INTERVAL_MS = 2500;
const DEFAULT_MAX_CHARS = 3400;
// Issue #2189: the watch loop re-reads the log every `intervalMs`, but it only
// ever renders the last `height` lines and looks for the exit footer, both of
// which live at the very end. Reading the whole file made a poll tick cost
// O(log size) — a 134 MB session log allocated 134 MB of string per tick.
const TERMINAL_WATCH_TAIL_BYTES = 256 * 1024;
const GITHUB_URL_RE = /https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[^\s"'`<>]+/i;
const activeWatches = new Map();

function readOptionValue(tokens, index, inlineValue, optionName, errors) {
  if (inlineValue !== null) return { value: inlineValue, nextIndex: index };
  const next = tokens[index + 1];
  if (!next || next.startsWith('--')) {
    errors.push(`${optionName} requires a value`);
    return { value: null, nextIndex: index };
  }
  return { value: next, nextIndex: index + 1 };
}

function parseIntegerOption(value, optionName, errors, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== String(value).trim() || parsed < min || parsed > max) {
    errors.push(`${optionName} must be an integer from ${min} to ${max}`);
    return null;
  }
  return parsed;
}

export function parseTerminalWatchArgs(text) {
  const tokens = parseCommandArgs(String(text || ''));
  const options = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, intervalMs: DEFAULT_INTERVAL_MS, maxChars: DEFAULT_MAX_CHARS };
  const errors = [];
  let sessionId = extractSessionIdFromText(text);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (extractSessionIdFromText(token)) {
      sessionId ||= extractSessionIdFromText(token);
      continue;
    }
    if (!token.startsWith('--')) {
      errors.push(`Unexpected argument: ${token}`);
      continue;
    }

    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? null : token.slice(eq + 1);
    const read = () => {
      const result = readOptionValue(tokens, i, inlineValue, name, errors);
      i = result.nextIndex;
      return result.value;
    };

    if (['--width', '--columns', '--cols', '--terminal-width'].includes(name)) {
      const value = read();
      if (value !== null) options.width = parseIntegerOption(value, name, errors, { min: 20, max: 240 }) || options.width;
    } else if (['--height', '--lines', '--rows', '--terminal-height'].includes(name)) {
      const value = read();
      if (value !== null) options.height = parseIntegerOption(value, name, errors, { min: 5, max: 80 }) || options.height;
    } else if (['--interval', '--interval-ms'].includes(name)) {
      const value = read();
      if (value !== null) options.intervalMs = parseIntegerOption(value, name, errors, { min: 1000, max: 60000 }) || options.intervalMs;
    } else if (name === '--max-chars') {
      const value = read();
      if (value !== null) options.maxChars = parseIntegerOption(value, name, errors, { min: 500, max: 3800 }) || options.maxChars;
    } else if (name === '--size') {
      const value = read();
      const match = value?.match(/^(\d+)x(\d+)$/i);
      if (!match) errors.push('--size must use WIDTHxHEIGHT format, for example --size 120x25');
      else {
        options.width = parseIntegerOption(match[1], '--size width', errors, { min: 20, max: 240 }) || options.width;
        options.height = parseIntegerOption(match[2], '--size height', errors, { min: 5, max: 80 }) || options.height;
      }
    } else {
      errors.push(`Unknown option: ${name}`);
    }
  }

  return { sessionId, options, errors };
}

export function tailTextForTerminal(text, { width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const visibleLines = lines.slice(-height).map(line => {
    const expanded = line.replace(/\t/g, '    ');
    return expanded.length > width ? `...${expanded.slice(-(width - 3))}` : expanded;
  });
  let result = visibleLines.join('\n').trimEnd();
  if (!result) return '(no log output yet)';
  if (result.length > maxChars) {
    result = result.slice(-maxChars);
    const firstNewline = result.indexOf('\n');
    if (firstNewline > 0) result = result.slice(firstNewline + 1);
    result = `...[truncated]\n${result}`;
  }
  return result;
}

function sanitizeCodeBlock(text) {
  return String(text || '').replace(/```/g, "'''");
}

export function formatTerminalWatchMessage({ sessionId, statusResult = null, logText = '', options = {}, updateCount = 0, completed = false, repoDescription = null }) {
  const status = statusResult?.status || 'unknown';
  const width = options.width || DEFAULT_WIDTH;
  const height = options.height || DEFAULT_HEIGHT;
  const snapshot = sanitizeCodeBlock(tailTextForTerminal(logText, options));
  // Issue #1927: a completed-but-failed/killed session must not wear a success
  // ✅ — surface the failure so an OOM/SIGKILL is reported, not mistaken for a
  // clean finish. Both titles keep the "Terminal watch complete" phrase.
  const hasExit = Number.isInteger(statusResult?.exitCode);
  const failed = completed && (isFailureSessionStatus(status) || (hasExit && statusResult.exitCode !== 0));
  const title = !completed ? '🔄 Live terminal watch' : failed ? '❌ Terminal watch complete — session failed' : hasExit ? '✅ Terminal watch complete' : '⚠️ Terminal watch complete — exit unverified';
  const lines = [title, `Session: \`${sessionId}\``, `Status: \`${status}\``, `Terminal: \`${width}x${height}\``];
  if (repoDescription) lines.push(`Repo: \`${repoDescription}\``);
  if (!completed) lines.push(`Updates: ${updateCount}`);
  lines.push('', '```', snapshot, '```');
  return lines.join('\n');
}

async function readLogFile(logPath) {
  try {
    const { size } = await fs.stat(logPath);
    if (!size) return '';
    return await readLogTailText(logPath, { maxBytes: TERMINAL_WATCH_TAIL_BYTES });
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function extractGitHubUrlFromStatus(statusResult) {
  const match = String(statusResult?.command || '').match(GITHUB_URL_RE);
  return match ? match[0].replace(/[),.;]+$/, '') : null;
}

export async function resolveTerminalWatchRepository({ sessionInfo = null, statusResult = null, parseGitHubUrl, detectRepositoryVisibility }) {
  const url = sessionInfo?.url || extractGitHubUrlFromStatus(statusResult);
  if (!url || !parseGitHubUrl || !detectRepositoryVisibility) return { repoVisibility: null, repoDescription: null };
  const parsed = parseGitHubUrl(url);
  if (!parsed?.valid || !parsed.owner || !parsed.repo) return { repoVisibility: null, repoDescription: null };
  try {
    return {
      repoVisibility: await withTarget(parsed, () => detectRepositoryVisibility(parsed.owner, parsed.repo)),
      repoDescription: `${parsed.owner}/${parsed.repo}`,
    };
  } catch {
    console.error('[ERROR] /terminal_watch: detectRepositoryVisibility failed.');
    return { repoVisibility: null, repoDescription: `${parsed.owner}/${parsed.repo}` };
  }
}

async function querySessionStatusWithRetry(querySessionStatus, sessionId, verbose, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // eslint-disable-next-line no-await-in-loop -- a short retry while the session registers
    const statusResult = await querySessionStatus(sessionId, verbose);
    if (statusResult?.exists || attempt === attempts) return statusResult;
    // eslint-disable-next-line no-await-in-loop -- a short retry while the session registers
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return null;
}

export function isTerminalWatchSessionRequester({ sessionInfo = null, userId = null } = {}) {
  if (userId === null || userId === undefined) return false;
  if (sessionInfo?.requesterUserId === null || sessionInfo?.requesterUserId === undefined) return false;
  return String(sessionInfo.requesterUserId) === String(userId);
}

// Note: /terminal_watch never uploads the full session log itself (issue #1720).
// Use /log <uuid> if you want the log file delivered as a document.
function getDisplayedTerminalSnapshot(logText, options) {
  return sanitizeCodeBlock(tailTextForTerminal(logText, options));
}

/**
 * Issue #1927: decide whether a watched session has actually finished.
 *
 * A non-terminal `$ --status` (e.g. `executing`) is NOT trusted on its own —
 * start-command can keep reporting `executing` after the wrapped command was
 * SIGKILLed/OOM-killed (a lingering shell outlives it). Trusting that status
 * would make this watch poll forever and render a misleading "still running"
 * snapshot — the same silent-hang that left issue #1927's killed `/solve`
 * unreported, here in the watch loop. The execution-log FOOTER ("Exit Code: N")
 * that `start` writes is authoritative: once present the command has terminated,
 * full stop. In that case the displayed status is corrected to the real terminal
 * status (e.g. `killed`) so the kill is surfaced instead of a perpetual
 * `executing`.
 *
 * @returns {{completed: boolean, statusResult: object|null}}
 */
export function reconcileWatchCompletion(statusResult, logText, isTerminalSessionStatus) {
  const footer = parseSessionExitFooter(logText);
  if (statusResult?.status && isTerminalSessionStatus(statusResult.status)) {
    // Never upgrade a recorded failure to success from a conflicting footer.
    if (!footer.finished || isFailureSessionStatus(statusResult.status) || (Number.isInteger(statusResult.exitCode) && statusResult.exitCode !== 0)) return { completed: true, statusResult };
  }
  if (footer.finished) {
    const corrected = classifyExitStatus(footer.exitCode) || (footer.exitCode === 0 ? 'executed' : 'failed');
    return {
      completed: true,
      statusResult: { ...(statusResult || {}), status: corrected, exitCode: footer.exitCode, endTime: statusResult?.endTime || footer.endTime || null },
    };
  }
  return { completed: false, statusResult };
}

export function watchTerminalLogSession({ bot, chatId, messageId, sessionId, logPath, querySessionStatus, isTerminalSessionStatus, options = {}, repoDescription = null, verbose = false, initialStatusResult = null, initialLogText = null, initialMessage = '', schedule = setTimeout }) {
  const key = `${chatId}:${messageId}:${sessionId}`;
  activeWatches.get(key)?.stop();

  let stopped = false;
  const hasInitialLogText = initialLogText !== null && initialLogText !== undefined;
  let lastSnapshot = hasInitialLogText ? getDisplayedTerminalSnapshot(initialLogText, options) : null;
  const initialReconciled = hasInitialLogText ? reconcileWatchCompletion(initialStatusResult, initialLogText, isTerminalSessionStatus) : { completed: false, statusResult: initialStatusResult };
  let lastMessage = initialMessage || (hasInitialLogText ? formatTerminalWatchMessage({ sessionId, statusResult: initialReconciled.statusResult, logText: initialLogText, options, updateCount: 0, completed: initialReconciled.completed, repoDescription }) : '');
  let updateCount = 0;
  let timer = null;
  const intervalMs = options.intervalMs || DEFAULT_INTERVAL_MS;
  let retryMs = 0;

  const tick = async () => {
    if (stopped) return;
    let terminal = false;
    try {
      const rawStatus = await querySessionStatus(sessionId, verbose);
      const logText = await readLogFile(logPath);
      if (stopped) return;
      // Issue #1927: cross-check the authoritative log footer so a session killed
      // while `$ --status` still reports `executing` is detected as finished
      // instead of being polled forever with a misleading "running" snapshot.
      const { completed, statusResult } = reconcileWatchCompletion(rawStatus, logText, isTerminalSessionStatus);
      terminal = completed;
      const snapshot = getDisplayedTerminalSnapshot(logText, options);
      const snapshotChanged = snapshot !== lastSnapshot;
      const nextCount = snapshotChanged ? updateCount + 1 : updateCount;
      const message = formatTerminalWatchMessage({ sessionId, statusResult, logText, options, updateCount: nextCount, completed, repoDescription });
      const shouldEdit = !lastMessage || snapshotChanged || (completed && message !== lastMessage);
      if (shouldEdit && message !== lastMessage) {
        try {
          const receipt = await safeEditMessageText(bot.telegram, chatId, messageId, undefined, message, { verbose });
          if (receipt?.message_id !== messageId || String(receipt?.chat?.id) !== String(chatId)) throw new Error('Terminal watch edit unconfirmed');
        } catch (error) {
          if (!isTelegramMessageNotModifiedError(error)) throw error;
        }
        if (stopped) return;
        lastMessage = message;
      }
      updateCount = nextCount;
      lastSnapshot = snapshot;
      retryMs = 0;
      if (completed) {
        stopped = true;
        if (activeWatches.get(key) === control) activeWatches.delete(key);
        return;
      }
    } catch {
      if (!retryMs) console.error(`[terminal-watch] Error while watching ${sessionId}. Retrying with backoff.`);
      retryMs = Math.min(60000, 2 * (retryMs || intervalMs));
    }
    if (!stopped) {
      timer = schedule(tick, retryMs || intervalMs);
      // Keep retrying the original card while the bot runs. A lost final
      // receipt must not keep an otherwise finished process alive.
      if (terminal) timer.unref();
    }
  };

  const control = {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (activeWatches.get(key) === control) activeWatches.delete(key);
    },
  };
  activeWatches.set(key, control);
  timer = schedule(tick, 0);
  return control;
}

function buildUsage() {
  return 'Usage:\n• `/terminal_watch <UUID>` (alias: `/watch <UUID>`)\n• Reply to a session message with `/terminal_watch` or `/watch`\n\nOptions: `--size 120x25`, `--width 120`, `--height 25`, `--interval-ms 2500`, `--max-chars 3400`';
}

async function createWatchMessage({ ctx, targetChatId, replyToMessageId, text }) {
  if (targetChatId === ctx.chat.id) {
    return await safeReply(ctx, text, { reply_to_message_id: replyToMessageId });
  }
  return await safeSendMessage(ctx.telegram, targetChatId, text, replyToMessageId ? { reply_to_message_id: replyToMessageId } : {});
}

async function forwardOrCopyToDm(ctx, sourceMessage) {
  const userId = ctx.from?.id;
  if (!userId || !sourceMessage) return null;
  try {
    const forwarded = await ctx.telegram.forwardMessage(userId, ctx.chat.id, sourceMessage.message_id);
    return forwarded?.message_id || null;
  } catch (forwardError) {
    // A transport failure may follow a successful forward.
    if (![400, 403].includes(forwardError?.response?.error_code ?? forwardError?.code)) return null;
    try {
      const copied = await ctx.telegram.copyMessage(userId, ctx.chat.id, sourceMessage.message_id);
      return copied?.message_id || null;
    } catch {
      console.error('[ERROR] /terminal_watch: forward/copyMessage to DM failed.');
      return null;
    }
  }
}

async function startWatchFromResolvedSession({ bot, ctx, sessionId, statusResult, sessionInfo, decision, logPath, watchOptions, querySessionStatus, isTerminalSessionStatus, repoDescription, auto = false, verbose = false }) {
  if (auto && decision.destination !== 'chat') {
    verbose && console.log(`[VERBOSE] Auto terminal watch skipped for ${sessionId}: ${decision.reason}`);
    return { started: false, reason: decision.reason };
  }

  const targetChatId = decision.destination === 'chat' ? ctx.chat.id : ctx.from?.id;
  if (!targetChatId) return { started: false, reason: 'Missing target chat id' };

  const initialLogText = await readLogFile(logPath);
  const { completed: initialCompleted, statusResult: reconciledInitialStatus } = reconcileWatchCompletion(statusResult, initialLogText, isTerminalSessionStatus);
  const initialText = formatTerminalWatchMessage({ sessionId, statusResult: reconciledInitialStatus, logText: initialLogText, options: watchOptions, completed: initialCompleted, repoDescription });
  let replyToMessageId = ctx.message?.message_id || undefined;
  if (decision.destination === 'dm' && ctx.chat.type !== 'private') {
    replyToMessageId = await forwardOrCopyToDm(ctx, ctx.message?.reply_to_message || ctx.message);
  }

  const watchMessage = await createWatchMessage({ ctx, targetChatId, replyToMessageId, text: initialText });
  if (!Number.isSafeInteger(watchMessage?.message_id) || watchMessage.message_id <= 0 || String(watchMessage.chat?.id) !== String(targetChatId)) throw new Error('Watch delivery unconfirmed');
  watchTerminalLogSession({ bot, chatId: targetChatId, messageId: watchMessage.message_id, sessionId, logPath, querySessionStatus, isTerminalSessionStatus, options: watchOptions, repoDescription, verbose, initialStatusResult: statusResult, initialLogText, initialMessage: initialText });

  if (!auto && decision.destination === 'dm' && ctx.chat.type !== 'private') {
    await safeReply(ctx, `📬 Started terminal watch for \`${sessionId}\` in your direct messages.`, { reply_to_message_id: ctx.message.message_id, verbose });
  }
  return { started: true, messageId: watchMessage.message_id, sessionInfo };
}

export async function startAutoTerminalWatchForSession({ bot, ctx, sessionId, sessionInfo, verbose = false, options = {} }) {
  try {
    const runner = await import('../../docker/isolation/index.mjs');
    const { parseGitHubUrl, detectRepositoryVisibility } = await import('../../github/index.mjs');
    const statusResult = await querySessionStatusWithRetry(runner.querySessionStatus, sessionId, verbose);
    if (!statusResult?.exists) return { started: false, reason: 'Unknown session id' };
    const { repoVisibility, repoDescription } = await resolveTerminalWatchRepository({ sessionInfo, statusResult, parseGitHubUrl, detectRepositoryVisibility });
    const decision = decideLogDestination({ statusResult, sessionInfo, repoVisibility, chatType: ctx.chat?.type });
    if (decision.destination !== 'chat') return { started: false, reason: decision.reason };
    const logPath = resolveLogPath({ statusResult, isolationBackend: decision.isolationBackend });
    if (!logPath) return { started: false, reason: 'Missing log path' };
    return await startWatchFromResolvedSession({ bot, ctx, sessionId, statusResult, sessionInfo, decision, logPath, watchOptions: { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, intervalMs: DEFAULT_INTERVAL_MS, maxChars: DEFAULT_MAX_CHARS, ...options }, querySessionStatus: runner.querySessionStatus, isTerminalSessionStatus: runner.isTerminalSessionStatus, repoDescription, auto: true, verbose });
  } catch {
    console.error('[terminal-watch] Auto-start failed.');
    return { started: false, reason: 'Terminal watch unavailable' };
  }
}

export async function registerTerminalWatchCommand(bot, options) {
  const { VERBOSE = false, isOldMessage, isForwarded, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, detachHandler = handler => handler } = options;
  const runner = !options.querySessionStatus || !options.isTerminalSessionStatus ? await import('../../docker/isolation/index.mjs') : null;
  const querySessionStatus = options.querySessionStatus || runner.querySessionStatus;
  const isTerminalSessionStatus = options.isTerminalSessionStatus || runner.isTerminalSessionStatus;
  const getTrackedSessionInfo = options.getTrackedSessionInfo || (await import('../../sessions/monitor/index.mjs')).getTrackedSessionInfo;
  const detectRepositoryVisibility = options.detectRepositoryVisibility || (await import('../../github/index.mjs')).detectRepositoryVisibility;
  const parseGitHubUrl = options.parseGitHubUrl || (await import('../../github/index.mjs')).parseGitHubUrl;

  const handleTerminalWatchCommand = async ctx => {
    VERBOSE && console.log('[VERBOSE] /terminal_watch command received');
    if (isOldMessage && isOldMessage(ctx)) return;
    // Issue #1922: never re-execute a forwarded command.
    if (isForwarded && isForwarded(ctx)) {
      VERBOSE && console.log('[VERBOSE] /terminal_watch ignored: forwarded message');
      return;
    }

    const chat = ctx.chat;
    const message = ctx.message;
    if (!chat || !message) return;

    const parsedArgs = parseTerminalWatchArgs(message.text || '');
    if (parsedArgs.errors.length > 0) {
      await safeReply(ctx, `❌ Invalid /terminal_watch options:\n${parsedArgs.errors.map(e => `• ${e}`).join('\n')}\n\n${buildUsage()}`, { reply_to_message_id: message.message_id, verbose: VERBOSE });
      return;
    }

    const sessionId = parsedArgs.sessionId || extractSessionIdFromText(message.reply_to_message?.text || message.reply_to_message?.caption || '');
    if (!sessionId) {
      await safeReply(ctx, `❌ /terminal_watch requires a session id.\n\n${buildUsage()}`, { reply_to_message_id: message.message_id, verbose: VERBOSE });
      return;
    }

    const sessionInfo = getTrackedSessionInfo ? getTrackedSessionInfo(sessionId) : null;

    if (chat.type !== 'private') {
      if (isTerminalWatchSessionRequester({ sessionInfo, userId: ctx.from?.id })) {
        VERBOSE && console.log(`[VERBOSE] /terminal_watch allowed for session requester ${ctx.from?.id} on ${sessionId}`);
      } else {
        try {
          const member = await ctx.telegram.getChatMember(chat.id, ctx.from.id);
          if (member?.status !== 'creator' || !ctx.from.id || String(member.user?.id) !== String(ctx.from.id)) {
            await ctx.reply('❌ /terminal_watch is only available to the chat owner or the user who started this session.', { reply_to_message_id: message.message_id });
            return;
          }
        } catch {
          console.error('[ERROR] /terminal_watch: getChatMember failed.');
          await ctx.reply('❌ Failed to verify permissions for /terminal_watch.', { reply_to_message_id: message.message_id });
          return;
        }
      }
    }

    if ((isChatAuthorized || isTopicAuthorized) && !(await isChatAuthorized?.(chat.id)) && !(await isTopicAuthorized?.(ctx))) {
      const errMsg = buildAuthErrorMessage ? buildAuthErrorMessage(ctx) : `❌ This chat (ID: ${chat.id}) is not authorized.`;
      await ctx.reply(errMsg, { reply_to_message_id: message.message_id });
      return;
    }

    let statusResult;
    try {
      statusResult = await querySessionStatus(sessionId, VERBOSE);
    } catch {
      console.error('[ERROR] /terminal_watch: querySessionStatus failed.');
      await ctx.reply(`❌ Failed to query session status.`, { reply_to_message_id: message.message_id });
      return;
    }

    if (!statusResult?.exists) {
      await safeReply(ctx, `❌ Session \`${sessionId}\` is not known to start-command.`, { reply_to_message_id: message.message_id, verbose: VERBOSE });
      return;
    }

    const { repoVisibility, repoDescription } = await resolveTerminalWatchRepository({ sessionInfo, statusResult, parseGitHubUrl, detectRepositoryVisibility });
    const decision = decideLogDestination({ statusResult, sessionInfo, repoVisibility, chatType: chat.type });
    if (decision.destination === 'reject') {
      // Surface enough state to diagnose false-rejections like issue #1700.
      VERBOSE && console.log(`[VERBOSE] /terminal_watch rejected session ${sessionId}: reason="${decision.reason}" parsedIsolation=${JSON.stringify(statusResult?.isolation)} sessionInfoBackend=${JSON.stringify(sessionInfo?.isolationBackend)} rawHead=${JSON.stringify((statusResult?.raw || '').slice(0, 240))}`);
      await ctx.reply(`❌ ${decision.reason}`, { reply_to_message_id: message.message_id });
      return;
    }

    const logPath = resolveLogPath({ statusResult, isolationBackend: decision.isolationBackend });
    if (!logPath) {
      await ctx.reply('❌ Could not determine the log file path for this session.', { reply_to_message_id: message.message_id });
      return;
    }

    try {
      await startWatchFromResolvedSession({ bot, ctx, sessionId, statusResult, sessionInfo, decision, logPath, watchOptions: parsedArgs.options, querySessionStatus, isTerminalSessionStatus, repoDescription, verbose: VERBOSE });
    } catch (error) {
      console.error('[ERROR] /terminal_watch: failed to start watch.');
      const friendly = error?.code === 403 || /chat not found|bot can't initiate conversation/i.test(error?.message || '') ? 'I could not send you a DM. Please open a private chat with me and send /start, then try again.' : `Failed to start terminal watch.`;
      await ctx.reply(`❌ ${friendly}`, { reply_to_message_id: message.message_id });
    }
  };

  // Issue #3206: the session status and repository lookups run outside the update loop.
  const detachedTerminalWatchCommand = detachHandler(handleTerminalWatchCommand);
  bot.command('terminal_watch', detachedTerminalWatchCommand);
  bot.command('watch', detachedTerminalWatchCommand);
}

export const __INTERNAL_FOR_TESTS__ = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_CHARS,
  GITHUB_URL_RE,
};
