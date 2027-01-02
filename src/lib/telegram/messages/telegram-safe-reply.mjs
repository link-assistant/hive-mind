/* eslint-disable no-await-in-loop -- message chunks are sent in order */
import { deliveryCode, deliveryContext, deliveryId, deliveryOutcome } from '../delivery.mjs';
import { normalizeLocale, t } from '../../i18n/i18n.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { validateTelegramText } from './telegram-markdown-validator.mjs';

const FORMATTING_FALLBACK_INSTALLED = Symbol.for('hiveMind.telegramFormattingFallbackInstalled');
const DEFAULT_FORMATTING_FALLBACK_WARNING = '⚠️ Formatting error detected. Showing plain text fallback.';
export const TELEGRAM_TEXT_LIMIT = 4096;
const FORMATTING_FALLBACK_WARNINGS = {
  en: DEFAULT_FORMATTING_FALLBACK_WARNING,
  ru: '⚠️ Обнаружена ошибка форматирования. Показываю обычный текст.',
  zh: '⚠️ 检测到格式错误。正在显示纯文本备用内容。',
  hi: '⚠️ फ़ॉर्मैटिंग त्रुटि मिली। सादा पाठ fallback दिखाया जा रहा है।',
};

function splitOptions(options = {}) {
  const { fallbackLocale, locale, verbose, ...telegramOptions } = options || {};
  return {
    telegramOptions,
    fallbackLocale: fallbackLocale || locale || null,
    verbose: Boolean(verbose),
  };
}

function getTelegramErrorMessage(error) {
  return error?.response?.description || error?.description || error?.message || String(error || '');
}

// Explicit Bot API status takes precedence over diagnostic text.
function contradictsBadRequest(error) {
  const code = error?.response?.error_code ?? error?.error_code ?? error?.response?.status ?? error?.status;
  return error?.partialDelivery || (code != null && code !== 400);
}

export function isTelegramFormattingError(error) {
  if (contradictsBadRequest(error)) return false;
  const message = getTelegramErrorMessage(error);
  return /can't parse entities/i.test(message) || /can't find end of/i.test(message) || /entity.*parse/i.test(message) || /parse.*entity/i.test(message) || /character .* is reserved/i.test(message) || /unsupported start tag/i.test(message);
}

// An edit whose text and markup equal the current message is refused with a 400
// that says nothing about formatting. Callers already treat it as "the message
// is up to date", so it must reach them unchanged instead of being "fixed" by a
// plain-text fallback that replaces a correct message with a false formatting
// warning (issue #2301: 1462 of the 1474 fallbacks in one production bot log).
export function isTelegramMessageNotModifiedError(error) {
  if (contradictsBadRequest(error)) return false;
  return /message is not modified/i.test(getTelegramErrorMessage(error));
}

// 400s that describe the target (a deleted message, an unknown chat or topic),
// not the text. A plain-text retry hits the same wall, so reporting them as a
// "Formatting error" is a false positive; they are rethrown unchanged instead.
const TELEGRAM_TARGET_BAD_REQUEST_PATTERNS = [/message is not modified/i, /message to edit not found/i, /message can't be edited/i, /message_id_invalid/i, /chat not found/i, /message thread not found/i, /topic_closed/i, /topic_deleted/i];

export function isTelegramTargetBadRequestError(error) {
  const message = getTelegramErrorMessage(error);
  return TELEGRAM_TARGET_BAD_REQUEST_PATTERNS.some(pattern => pattern.test(message));
}

export function isTelegramMessageTooLongError(error) {
  if (contradictsBadRequest(error)) return false;
  const message = getTelegramErrorMessage(error);
  return /message is too long/i.test(message) || /message text is too long/i.test(message) || /text is too long/i.test(message) || /message_too_long/i.test(message) || (/bad request/i.test(message) && /too long/i.test(message) && /(message|text|caption)/i.test(message));
}

export function stripTelegramMarkdown(text) {
  return String(text ?? '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/```([\s\S]*?)```/g, '$1')
    .replace(/\\_/g, '_')
    .replace(/\\\*/g, '*')
    .replace(/\\`/g, '`')
    .replace(/\\\[/g, '[')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function findTelegramSplitIndex(text, limit) {
  const minUsefulSplit = Math.floor(limit * 0.45);
  const separators = ['\n\n', '\n', '. ', '; ', ', ', ' '];

  for (const separator of separators) {
    const searchEnd = Math.max(0, limit - separator.length);
    const index = text.lastIndexOf(separator, searchEnd);
    if (index >= minUsefulSplit) {
      return index + separator.length;
    }
  }

  return limit;
}

// A Markdown fenced code block opens/closes with ``` or ~~~ (optionally indented
// and, on the opening fence, followed by a language/info string). We track these
// so a split that lands inside a code block can close the fence on the current
// chunk and reopen it — repeating the language — on the next one (issue #1891).
const CODE_FENCE_RE = /^(\s*)(```+|~~~+)(.*)$/;

/**
 * Parse a single line as a Markdown code-fence delimiter.
 *
 * @param {string} line
 * @returns {{indent: string, marker: string, info: string}|null}
 *   The fence parts, or `null` when the line is not a fence.
 */
export function parseCodeFence(line) {
  const match = CODE_FENCE_RE.exec(line);
  if (!match) return null;
  return { indent: match[1], marker: match[2], info: match[3].trim() };
}

/**
 * Hard-split a single physical line that is itself longer than `limit` into
 * pieces that each fit, preferring a break at a natural separator near the end
 * and falling back to a hard character cut. Used only for pathologically long
 * lines (normal queue/help lines are short).
 *
 * @param {string} line
 * @param {number} limit
 * @returns {string[]}
 */
function splitLongLine(line, limit) {
  const pieces = [];
  let remaining = line;
  while (remaining.length > limit) {
    let splitAt = findTelegramSplitIndex(remaining, limit);
    if (splitAt <= 0 || splitAt > limit) splitAt = limit;
    let piece = remaining.slice(0, splitAt);
    if (!piece.trim()) {
      splitAt = limit;
      piece = remaining.slice(0, splitAt);
    }
    if (/[\uD800-\uDBFF]$/.test(piece) && /[\uDC00-\uDFFF]/.test(remaining[splitAt])) {
      splitAt--;
      piece = remaining.slice(0, splitAt);
    }
    pieces.push(piece);
    remaining = remaining.slice(splitAt);
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

/**
 * Split a (possibly oversized) Telegram message into chunks that each stay
 * within `limit` characters.
 *
 * Splitting happens on line boundaries so inline Markdown entities (bold,
 * italic, links — none of which may span a newline in Telegram's legacy
 * Markdown) are never cut in half. Fenced code blocks, which *do* span lines,
 * are kept valid across the split: when a break lands inside a code block the
 * current chunk gets a closing fence appended and the next chunk re-opens the
 * fence with the same marker and language (issue #1891).
 *
 * @param {string} text
 * @param {number} [limit=TELEGRAM_TEXT_LIMIT]
 * @returns {string[]} One or more chunks; always at least one element.
 */
export function splitTelegramMessageText(text, limit = TELEGRAM_TEXT_LIMIT) {
  const source = String(text ?? '');
  if (!Number.isSafeInteger(limit) || limit < 2) throw new RangeError('Invalid Telegram chunk limit');
  if (source.length <= limit) return [source];

  const chunks = [];
  let current = '';
  let opening = '';
  let closing = '';

  for (const raw of source.split('\n')) {
    const fence = parseCodeFence(raw);
    const closes = closing && fence && !fence.info && fence.marker.startsWith(closing.trim());
    const nextClosing = !closing && fence ? fence.indent + fence.marker : '';
    // A pathological info string could leave only a character or two
    // per message. Fall back to ordinary splitting and markup preflight.
    const opens = nextClosing && raw.length + nextClosing.length + 2 <= limit / 2;
    const reserve = closes ? 0 : opens ? nextClosing.length + 1 : closing ? closing.length + 1 : 0;
    const available = limit - reserve - (opening ? opening.length + 1 : 0);
    if (closes && raw.length > available) return splitLongLine(source, limit);
    const lines = raw.length > available ? splitLongLine(raw, available) : [raw];
    for (const [index, line] of lines.entries()) {
      if (current && (index > 0 || current.length + 1 + line.length + reserve > limit)) {
        chunks.push(closing ? current + '\n' + closing : current);
        current = opening;
      }
      current = current ? current + '\n' + line : line;
    }
    if (closes) {
      opening = closing = '';
    } else if (opens) {
      opening = raw;
      closing = nextClosing;
    }
  }
  if (closing) current += '\n' + closing;
  if (current || !chunks.length) chunks.push(current);
  return chunks;
}

function getFormattingFallbackWarning(locale) {
  const key = 'telegram.formatting_fallback_warning';
  const normalizedLocale = normalizeLocale(locale);
  const warning = t(key, {}, locale ? { locale } : {});
  if (warning !== key && (normalizedLocale === 'en' || warning !== DEFAULT_FORMATTING_FALLBACK_WARNING)) return warning;
  return FORMATTING_FALLBACK_WARNINGS[normalizedLocale] || DEFAULT_FORMATTING_FALLBACK_WARNING;
}

export function buildTelegramFormattingFallbackText(text, options = {}) {
  const locale = options?.fallbackLocale || options?.locale || null;
  return `${getFormattingFallbackWarning(locale)}\n\n${stripTelegramMarkdown(text)}`;
}

function logFormattingFailure(scope, error, text, verbose, fallbackText) {
  if (verbose && fallbackText) console.error(`[telegram-bot] Failing message (${Buffer.byteLength(text)} bytes), Fallback message (${Buffer.byteLength(fallbackText)} bytes)`);
  console.error(`[telegram-bot] ${scope}: formatted Telegram message failed code=${deliveryCode(error)} bytes=${Buffer.byteLength(text)}`);
}

function logMessageTooLongFailure(scope, error, text) {
  console.error(`[telegram-bot] ${scope}: Telegram message exceeded ${TELEGRAM_TEXT_LIMIT} character limit code=${deliveryCode(error)} chars=${text.length}`);
}

function logChunking(scope, text, chunks) {
  if (chunks.length > 1) console.warn(`[telegram-bot] ${scope}: splitting ${text.length} characters into ${chunks.length} messages.`);
}

export function describeTelegramSendTarget(target) {
  if (!target || typeof target !== 'object') return target === undefined || target === null ? 'chat=unknown' : `chat=${target}`;
  const parts = [];
  if (target.chatId !== undefined && target.chatId !== null) parts.push(`chat=${target.chatId}`);
  if (target.messageId !== undefined && target.messageId !== null) parts.push(`message=${target.messageId}`);
  if (target.inlineMessageId) parts.push(`inline=${target.inlineMessageId}`);
  if (target.threadId !== undefined && target.threadId !== null) parts.push(`thread=${target.threadId}`);
  return parts.length ? parts.join(' ') : 'chat=unknown';
}

function logSendAttempt({ scope, text }) {
  const id = deliveryContext.getStore()?.id ?? deliveryId();
  console.log(`[telegram-send] ${id} ${scope} → chars=${text.length} bytes=${Buffer.byteLength(text)}`);
  return id;
}

function logSendSuccess({ id, scope }) {
  console.log(`[telegram-send] ${id} ${scope} ✓ delivered`);
}

function logSendRejected({ id, scope, error }) {
  if (deliveryOutcome(error) === 'unchanged') return console.log(`[telegram-send] ${id} ${scope} unchanged code=${deliveryCode(error)}`);
  console.error(`[telegram-send] ${id} ${scope} ✗ ${deliveryOutcome(error)} code=${deliveryCode(error)}`);
}

// The outer safe helper already sanitizes, validates and handles fallbacks.
// Avoid a second pass when Telegraf delegates to its wrapped client.
function sendOnce(id, fn) {
  return deliveryContext.run({ ...deliveryContext.getStore(), id, formatted: true }, fn);
}

/**
 * A Bot API `400 Bad Request` is never a partial delivery: Telegram refused the
 * message outright, so retrying it as plain text cannot duplicate anything.
 * This is the safety net that makes "no silent failures" (issue #2166) hold even
 * for rejections this module does not recognise yet.
 */
export function isTelegramBadRequestError(error) {
  if (contradictsBadRequest(error)) return false;
  if (error?.response?.error_code === 400 || error?.error_code === 400) return true;
  return /^\s*400:/.test(getTelegramErrorMessage(error)) || /bad request/i.test(getTelegramErrorMessage(error));
}

function getPlainTextOptions(telegramOptions) {
  return { ...telegramOptions, parse_mode: undefined, entities: undefined };
}

// A failure describes only the current request. Once a prior part
// succeeded, even a definitive refusal cannot authorize replay of the batch.
function partialDelivery(cause) {
  return Object.assign(new Error('Partial Telegram delivery', { cause }), { partialDelivery: true });
}

async function sendInOrder(chunks, send, afterEdit = false) {
  let first;
  for (const [index, chunk] of chunks.entries()) {
    try {
      const result = await send(chunk);
      if (index === 0) first = result;
    } catch (cause) {
      if ((!index && !afterEdit) || cause?.partialDelivery) throw cause;
      throw partialDelivery(cause);
    }
  }
  return first;
}

async function sendPlainTextChunks({ text, telegramOptions, scope, verbose, sendChunk, target }) {
  const plainOptions = getPlainTextOptions(telegramOptions);
  const chunks = splitTelegramMessageText(text);
  logChunking(`${scope}:plainText`, text, chunks, verbose);

  return sendInOrder(chunks, async chunk => {
    const id = logSendAttempt({ scope: `${scope}:plainText`, target, text: chunk, options: plainOptions, verbose });
    try {
      const result = await sendOnce(id, () => sendChunk(chunk, plainOptions));
      logSendSuccess({ id, scope: `${scope}:plainText`, result });
      return result;
    } catch (error) {
      logSendRejected({ id, scope: `${scope}:plainText`, error });
      throw error;
    }
  });
}

/**
 * Check a chunk *before* it reaches the Bot API (issue #2166, requirement R2).
 *
 * Telegram answers an unterminated entity with an opaque
 * `Can't find end of the entity starting at byte offset N`, so catching it here
 * both saves a doomed round trip and lets the log name the offending characters.
 *
 * @returns {{valid: boolean, description?: string, byteOffset?: number, context?: string}}
 */
function preflightChunk({ scope, chunk, telegramOptions, fallbackLocale, verbose }) {
  const validation = validateTelegramText(chunk, telegramOptions?.parse_mode);
  if (validation.valid) return validation;
  console.error(`[telegram-send] ${scope}: pre-send validation rejected a ${telegramOptions?.parse_mode} message: invalid markup`);
  console.error(`[telegram-send] ${scope}: byte offset ${validation.byteOffset}`);
  const fallbackText = buildTelegramFormattingFallbackText(chunk, { fallbackLocale });
  logFormattingFailure(`${scope}:preflight`, { description: validation.description }, chunk, verbose, fallbackText);
  return { ...validation, fallbackText };
}

async function sendTelegramTextChunks({ text, telegramOptions, fallbackLocale, verbose, scope, sendChunk, target }) {
  const chunks = splitTelegramMessageText(text);
  logChunking(scope, text, chunks, verbose);

  return sendInOrder(chunks, async chunk => {
    const preflight = preflightChunk({ scope, chunk, telegramOptions, fallbackLocale, verbose });
    if (!preflight.valid) {
      return sendPlainTextChunks({
        text: preflight.fallbackText,
        telegramOptions,
        scope: `${scope}:preflight`,
        verbose,
        sendChunk,
        target,
      });
    }

    const id = logSendAttempt({ scope, target, text: chunk, options: telegramOptions, verbose });
    try {
      const result = await sendOnce(id, () => sendChunk(chunk, telegramOptions));
      logSendSuccess({ id, scope, result });
      return result;
    } catch (error) {
      logSendRejected({ id, scope, error });
      if (isTelegramTargetBadRequestError(error)) throw error;
      let fallbackText;
      if (isTelegramFormattingError(error)) {
        fallbackText = buildTelegramFormattingFallbackText(chunk, { fallbackLocale });
        logFormattingFailure(scope, error, chunk, verbose, fallbackText);
      } else if (isTelegramMessageTooLongError(error)) {
        fallbackText = stripTelegramMarkdown(chunk);
        logMessageTooLongFailure(scope, error, chunk, verbose, fallbackText);
      } else if (telegramOptions?.parse_mode && isTelegramBadRequestError(error)) {
        // Unrecognised 400: the message was definitely not delivered, so a plain
        // text retry is safe and keeps the failure from being silent.
        fallbackText = buildTelegramFormattingFallbackText(chunk, { fallbackLocale });
        logFormattingFailure(scope, error, chunk, verbose, fallbackText);
      } else {
        throw error;
      }

      return sendPlainTextChunks({
        text: fallbackText,
        telegramOptions,
        scope,
        verbose,
        sendChunk,
        target,
      });
    }
  });
}

function sendRemainingEditChunks({ chunks, sendFollowUpChunk, scope, plain, ...options }) {
  if (chunks.length && !sendFollowUpChunk) throw Object.assign(new Error('Partial Telegram edit, chat_id unavailable'), { partialDelivery: true });
  const send = plain ? sendPlainTextChunks : sendTelegramTextChunks;
  return sendInOrder(chunks, text => send({ ...options, text, scope: scope + ':followUp', sendChunk: sendFollowUpChunk }), true);
}

async function editTelegramTextChunks({ text, telegramOptions, followUpTelegramOptions = telegramOptions, fallbackLocale, verbose, scope, editChunk, sendFollowUpChunk, target }) {
  const chunks = splitTelegramMessageText(text);
  logChunking(scope, text, chunks, verbose);

  const [firstChunk, ...remainingChunks] = chunks;
  const preflight = preflightChunk({ scope, chunk: firstChunk, telegramOptions, fallbackLocale, verbose });
  let editError = null;
  if (preflight.valid) {
    const id = logSendAttempt({ scope, target, text: firstChunk, options: telegramOptions, verbose });
    let result;
    try {
      result = await sendOnce(id, () => editChunk(firstChunk, telegramOptions));
      logSendSuccess({ id, scope, result });
    } catch (error) {
      if (isTelegramMessageNotModifiedError(error)) {
        if (remainingChunks.length) throw partialDelivery(error);
        console.log(`[telegram-send] ${id} ${scope} = unchanged (the message already shows this text)`);
        throw error;
      }
      logSendRejected({ id, scope, error });
      if (isTelegramTargetBadRequestError(error)) throw error;
      if (error == null) throw new Error('Missing Telegram edit error', { cause: error });
      editError = error;
    }
    if (editError === null) {
      await sendRemainingEditChunks({
        chunks: remainingChunks,
        telegramOptions: followUpTelegramOptions,
        fallbackLocale,
        verbose,
        scope,
        sendFollowUpChunk,
        target,
      });
      return result;
    }
  }

  {
    const error = editError;
    let fallbackText;
    if (error === null) {
      fallbackText = preflight.fallbackText;
    } else if (isTelegramFormattingError(error)) {
      fallbackText = buildTelegramFormattingFallbackText(firstChunk, { fallbackLocale });
      logFormattingFailure(scope, error, firstChunk, verbose, fallbackText);
    } else if (isTelegramMessageTooLongError(error)) {
      fallbackText = stripTelegramMarkdown(firstChunk);
      logMessageTooLongFailure(scope, error, firstChunk, verbose, fallbackText);
    } else if (telegramOptions?.parse_mode && isTelegramBadRequestError(error)) {
      fallbackText = buildTelegramFormattingFallbackText(firstChunk, { fallbackLocale });
      logFormattingFailure(scope, error, firstChunk, verbose, fallbackText);
    } else {
      throw error;
    }

    const plainOptions = getPlainTextOptions(telegramOptions);
    const fallbackChunks = splitTelegramMessageText(fallbackText);
    logChunking(`${scope}:plainText`, fallbackText, fallbackChunks, verbose);
    const [firstFallbackChunk, ...remainingFallbackChunks] = fallbackChunks;
    const plainId = logSendAttempt({ scope: `${scope}:plainText`, target, text: firstFallbackChunk, options: plainOptions, verbose });
    let result;
    try {
      result = await sendOnce(plainId, () => editChunk(firstFallbackChunk, plainOptions));
      logSendSuccess({ id: plainId, scope: `${scope}:plainText`, result });
    } catch (plainError) {
      logSendRejected({ id: plainId, scope: `${scope}:plainText`, error: plainError });
      if ((remainingFallbackChunks.length || remainingChunks.length) && isTelegramMessageNotModifiedError(plainError)) throw partialDelivery(plainError);
      throw plainError;
    }
    await sendRemainingEditChunks({
      plain: true,
      chunks: [...remainingFallbackChunks, ...remainingChunks.map(stripTelegramMarkdown)],
      telegramOptions: followUpTelegramOptions,
      verbose,
      scope,
      sendFollowUpChunk,
      target,
    });
    return result;
  }
}

// Issue #1460/#1497/#1788: try Markdown first, fall back to localized plain text on parsing errors.
export async function safeReply(ctx, text, options = {}) {
  const { telegramOptions, fallbackLocale, verbose } = splitOptions(options);
  const firstOptions = { parse_mode: 'Markdown', ...telegramOptions };
  return await sendTelegramTextChunks({
    text: await sanitizeForPublication(text),
    telegramOptions: firstOptions,
    fallbackLocale,
    verbose,
    scope: 'safeReply',
    target: { chatId: ctx?.chat?.id, threadId: firstOptions.message_thread_id },
    sendChunk: (chunk, chunkOptions) => ctx.reply(chunk, chunkOptions),
  });
}

/**
 * Bot-initiated send (no `ctx`): same funnel as {@link safeReply}.
 *
 * Used by background senders (session monitor, subscriber broadcasts) that hold
 * a `Telegram` client instead of a context (issue #2166).
 *
 * @param {object} telegram - Telegraf `Telegram` client.
 * @param {number|string} chatId - Target chat.
 * @param {string} text - Message text.
 * @param {object} [options] - Telegram options plus `fallbackLocale`/`verbose`.
 */
export async function safeSendMessage(telegram, chatId, text, options = {}) {
  const { telegramOptions, fallbackLocale, verbose } = splitOptions(options);
  const firstOptions = { parse_mode: 'Markdown', ...telegramOptions };
  return await sendTelegramTextChunks({
    text: await sanitizeForPublication(text),
    telegramOptions: firstOptions,
    fallbackLocale,
    verbose,
    scope: 'safeSendMessage',
    target: { chatId, threadId: firstOptions.message_thread_id },
    sendChunk: (chunk, chunkOptions) => telegram.sendMessage(chatId, chunk, chunkOptions),
  });
}

export async function safeEditMessageText(telegram, chatId, messageId, inlineMessageId, text, options = {}) {
  const { telegramOptions, fallbackLocale, verbose } = splitOptions(options);
  const firstOptions = { parse_mode: 'Markdown', ...telegramOptions };
  // message_thread_id selects the destination for new messages but is not a
  // valid editMessageText parameter. Keep it only for overflow follow-ups.
  const { message_thread_id: messageThreadId, ...editOptions } = firstOptions;
  return await editTelegramTextChunks({
    text: await sanitizeForPublication(text),
    telegramOptions: editOptions,
    followUpTelegramOptions: firstOptions,
    fallbackLocale,
    verbose,
    scope: 'safeEditMessageText',
    target: { chatId, messageId, inlineMessageId, threadId: messageThreadId },
    editChunk: (chunk, chunkOptions) => telegram.editMessageText(chatId, messageId, inlineMessageId, chunk, chunkOptions),
    sendFollowUpChunk: chatId !== undefined && chatId !== null && typeof telegram.sendMessage === 'function' ? (chunk, chunkOptions) => telegram.sendMessage(chatId, chunk, chunkOptions) : null,
  });
}

/**
 * Telegram truncates media captions at 1024 characters (text messages get 4096).
 */
export const TELEGRAM_CAPTION_LIMIT = 1024;

/**
 * Make media options safe to send (issue #2166).
 *
 * A document/photo caption is parsed with the same entity parser as a message,
 * so `caption: '📁 Log for session `abc`'` with an unbalanced backtick makes the
 * whole upload fail with an opaque 400 — and, because captions were never routed
 * through the send funnel, the failure was invisible. This validates the caption
 * *before* the call and degrades to plain text instead.
 *
 * @param {object} options - Telegram options (may carry `caption`/`parse_mode`).
 * @param {{scope?: string, verbose?: boolean}} [context]
 * @returns {object} Options safe to hand to the Bot API.
 */
export function buildSafeCaptionOptions(options = {}, { scope = 'caption', verbose = false } = {}) {
  const { telegramOptions } = splitOptions(options);
  const caption = telegramOptions.caption;
  if (typeof caption !== 'string' || caption.length === 0) return telegramOptions;

  let text = caption;
  let parseMode = telegramOptions.parse_mode;

  if (parseMode) {
    const validation = validateTelegramText(text, parseMode);
    if (!validation.valid) {
      console.error(`[telegram-send] ${scope}: pre-send validation rejected a ${parseMode} caption: invalid markup`);
      if (verbose) console.error(`[telegram-send] ${scope}: byte offset ${validation.byteOffset}`);
      text = stripTelegramMarkdown(text);
      parseMode = undefined;
    }
  }

  if (text.length > TELEGRAM_CAPTION_LIMIT) {
    console.warn(`[telegram-send] ${scope}: caption is ${text.length} chars, truncating to ${TELEGRAM_CAPTION_LIMIT} (Telegram limit).`);
    text = `${stripTelegramMarkdown(text)
      .slice(0, TELEGRAM_CAPTION_LIMIT - 1)
      .replace(/[\uD800-\uDBFF]$/, '')}…`;
    parseMode = undefined;
  }

  if (caption !== text) delete telegramOptions.caption_entities;
  return { ...telegramOptions, caption: text, parse_mode: parseMode };
}

async function sendMediaWithCaptionFallback({ scope, target, options, verbose, send }) {
  const safeOptions = buildSafeCaptionOptions(options, { scope, verbose });
  const id = logSendAttempt({ scope, target, text: safeOptions.caption ?? '', options: safeOptions, verbose });
  try {
    const result = await send(safeOptions);
    logSendSuccess({ id, scope, result });
    return result;
  } catch (error) {
    logSendRejected({ id, scope, error });
    if (!safeOptions.parse_mode || !isTelegramBadRequestError(error) || isTelegramTargetBadRequestError(error)) throw error;
    const plainOptions = { ...safeOptions, parse_mode: undefined, caption: typeof safeOptions.caption === 'string' ? stripTelegramMarkdown(safeOptions.caption) : safeOptions.caption };
    logFormattingFailure(scope, error, safeOptions.caption, verbose, plainOptions.caption);
    const retryId = logSendAttempt({ scope: `${scope}:plainText`, target, text: plainOptions.caption ?? '', options: plainOptions, verbose });
    try {
      const result = await send(plainOptions);
      logSendSuccess({ id: retryId, scope: `${scope}:plainText`, result });
      return result;
    } catch (plainError) {
      logSendRejected({ id: retryId, scope: `${scope}:plainText`, error: plainError });
      throw plainError;
    }
  }
}

/**
 * `ctx.replyWithDocument` with caption validation, logging and plain-text fallback.
 */
export async function safeReplyWithDocument(ctx, document, options = {}) {
  const { verbose } = splitOptions(options);
  return await sendMediaWithCaptionFallback({
    scope: 'safeReplyWithDocument',
    target: { chatId: ctx?.chat?.id },
    options,
    verbose,
    send: sendOptions => ctx.replyWithDocument(document, sendOptions),
  });
}

/**
 * `telegram.sendDocument` with caption validation, logging and plain-text fallback.
 */
export async function safeSendDocument(telegram, chatId, document, options = {}) {
  const { verbose } = splitOptions(options);
  return await sendMediaWithCaptionFallback({
    scope: 'safeSendDocument',
    target: { chatId },
    options,
    verbose,
    send: sendOptions => telegram.sendDocument(chatId, document, sendOptions),
  });
}

function wrapTelegramSendMessage(telegram, defaults = {}) {
  const original = telegram?.sendMessage;
  if (typeof original !== 'function') return;

  telegram.sendMessage = async function wrappedTelegramSendMessage(...args) {
    const text = args[1];
    const originalOptions = args[2] || {};
    const { telegramOptions, fallbackLocale, verbose } = splitOptions(originalOptions);
    args[2] = telegramOptions;

    if (typeof text !== 'string' || deliveryContext.getStore()?.formatted) return await original.apply(this, args);
    const sanitizedText = await sanitizeForPublication(text);

    return await sendTelegramTextChunks({
      text: sanitizedText,
      telegramOptions,
      fallbackLocale: fallbackLocale || defaults.fallbackLocale,
      verbose: verbose || defaults.verbose,
      scope: 'sendMessage',
      target: { chatId: args[0], threadId: telegramOptions.message_thread_id },
      sendChunk: (chunk, chunkOptions) => {
        const chunkArgs = [...args];
        chunkArgs[1] = chunk;
        chunkArgs[2] = chunkOptions;
        return original.apply(this, chunkArgs);
      },
    });
  };
}

function wrapTelegramEditMessageText(telegram, defaults = {}) {
  const original = telegram?.editMessageText;
  if (typeof original !== 'function') return;

  telegram.editMessageText = async function wrappedTelegramEditMessageText(...args) {
    const text = args[3];
    const originalOptions = args[4] || {};
    const { telegramOptions, fallbackLocale, verbose } = splitOptions(originalOptions);
    const { message_thread_id: messageThreadId, ...editOptions } = telegramOptions;
    args[4] = editOptions;

    if (typeof text !== 'string' || deliveryContext.getStore()?.formatted) return await original.apply(this, args);
    const sanitizedText = await sanitizeForPublication(text);

    return await editTelegramTextChunks({
      text: sanitizedText,
      telegramOptions: editOptions,
      followUpTelegramOptions: telegramOptions,
      fallbackLocale: fallbackLocale || defaults.fallbackLocale,
      verbose: verbose || defaults.verbose,
      scope: 'editMessageText',
      target: { chatId: args[0], messageId: args[1], inlineMessageId: args[2], threadId: messageThreadId },
      editChunk: (chunk, chunkOptions) => {
        const chunkArgs = [...args];
        chunkArgs[3] = chunk;
        chunkArgs[4] = chunkOptions;
        return original.apply(this, chunkArgs);
      },
      sendFollowUpChunk: args[0] !== undefined && args[0] !== null && typeof this.sendMessage === 'function' ? (chunk, chunkOptions) => this.sendMessage(args[0], chunk, chunkOptions) : null,
    });
  };
}

export function installTelegramFormattingFallback(telegram, options = {}) {
  if (!telegram || telegram[FORMATTING_FALLBACK_INSTALLED]) return telegram;

  const defaults = {
    fallbackLocale: options.fallbackLocale || options.locale || null,
    verbose: Boolean(options.verbose),
  };

  wrapTelegramSendMessage(telegram, defaults);
  wrapTelegramEditMessageText(telegram, defaults);
  telegram[FORMATTING_FALLBACK_INSTALLED] = true;
  return telegram;
}
