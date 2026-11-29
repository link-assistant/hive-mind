/**
 * Tell the Telegram user that a command is waiting for GitHub API limits to
 * reset, and keep that one message up to date until the command answers
 * (issue #4193).
 *
 * Before this, `/solve` (and its `/claude`, `/codex`, ... aliases) ran its
 * GitHub pre-checks — invite acceptance, entity existence, repository preflight,
 * blockers — before saying anything. With the quota spent, each check waited
 * silently for `reset + 10 min + jitter` inside the shared retry loop, so the
 * chat saw no answer at all, and users re-sent the command.
 *
 * The reporter plugs into src/github-rate-limit-wait-observer.lib.mjs:
 *   - on the first wait it posts a "waiting for GitHub API limits" message
 *     (or, for commands that already show a status message, edits that one);
 *   - on later waits and on resume it edits the same message;
 *   - the command's next answer (starting, queued, rejected) replaces that
 *     message through {@link GitHubLimitStatusReporter.reply}, so the chat ends
 *     up with one message per task, exactly as without a wait.
 */

import { withGitHubRateLimitWaitObserver, withoutGitHubRateLimitWaitObservers } from './github-rate-limit-wait-observer.lib.mjs';
import { t } from './i18n.lib.mjs';
import { escapeMarkdown } from './telegram-markdown.lib.mjs';
import { safeReply as defaultSafeReply, safeEditMessageText as defaultSafeEditMessageText } from './telegram-safe-reply.lib.mjs';

/**
 * `2026-11-29 16:25 UTC`. UTC on purpose: the bot never probes the host's or
 * the user's time zone, and a chat can have members anywhere.
 *
 * @param {Date|null|undefined} date
 * @returns {string|null}
 */
export const formatUtcMinute = date => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

/** Whole minutes until `date`, at least 1 while it is still ahead. */
const minutesUntil = (date, now) => {
  if (!(date instanceof Date)) return null;
  const ms = date.getTime() - now;
  return ms <= 0 ? 0 : Math.max(1, Math.ceil(ms / 60_000));
};

/** A retry label inside a code span: a backtick would end the span early. */
const codeSpan = text => `\`${String(text || 'gh').replace(/`/g, "'")}\``;

/**
 * Build the Telegram (legacy Markdown) text for one rate-limit wait event.
 *
 * @param {import('./github-rate-limit-wait-observer.lib.mjs').GitHubRateLimitWaitEvent} event
 * @param {{ subject?: string|null, locale?: string|null, now?: number }} [options]
 *   `subject` is what is being checked (a URL), unescaped.
 * @returns {string}
 */
export const formatGitHubLimitWaitMessage = (event, { subject = null, locale = null, now = Date.now() } = {}) => {
  const tr = (key, params = {}) => t(key, params, { locale });
  const subjectText = subject ? escapeMarkdown(subject) : tr('telegram.github_limit_subject_default');
  if (event?.phase === 'resumed') return tr('telegram.github_limit_resumed', { subject: subjectText });
  const deadline = formatUtcMinute(event?.deadline) || '?';
  const minutes = minutesUntil(event?.deadline, now) ?? '?';
  const resetLine = event?.reset instanceof Date ? tr('telegram.github_limit_reset_known', { resetAt: formatUtcMinute(event.reset) }) : tr('telegram.github_limit_reset_unknown');
  return tr('telegram.github_limit_wait', { subject: subjectText, operation: codeSpan(event?.label), deadline, minutes, resetLine, attempt: event?.attempt ?? '?', maxAttempts: event?.maxAttempts ?? '?' });
};

/**
 * @typedef {object} GitHubLimitStatusReporter
 * @property {(event: object) => Promise<void>} observer - pass to withGitHubRateLimitWaitObserver.
 * @property {<T>(fn: () => T) => T} run - run `fn` with this reporter observing its GitHub waits.
 * @property {(text: string, options?: object) => Promise<object>} reply - answer the command:
 *   replaces the wait message when one is showing, otherwise replies normally.
 * @property {() => boolean} isShowingWait - a wait message of this reporter is on screen.
 * @property {() => number} waitCount - how many waits were reported.
 * @property {(subject: string|null) => void} setSubject - name what is being checked once it is known.
 * @property {() => Promise<void>} finish - close a wait message the command never answered through `reply`.
 */

/**
 * @param {object} options
 * @param {object} options.ctx - Telegraf context of the command.
 * @param {string|null} [options.subject] - what is being checked (URL), unescaped.
 * @param {string|null} [options.locale]
 * @param {number|null} [options.replyToMessageId] - the command message.
 * @param {object|null} [options.existingMessage] - a status message the command
 *   already shows; waits are written into it instead of posting a new one, and
 *   {@link GitHubLimitStatusReporter.reply} does not take it over.
 * @param {Function} [options.safeReply]
 * @param {Function} [options.safeEditMessageText]
 * @param {() => number} [options.now]
 * @param {boolean} [options.verbose]
 * @param {(message: string) => void} [options.log]
 * @returns {GitHubLimitStatusReporter}
 */
export const createGitHubLimitStatusReporter = ({ ctx, subject = null, locale = null, replyToMessageId = null, existingMessage = null, safeReply = defaultSafeReply, safeEditMessageText = defaultSafeEditMessageText, now = () => Date.now(), verbose = false, log = message => console.log(message) } = {}) => {
  let ownMessage = null;
  let waits = 0;
  let currentSubject = subject;
  // Edits and the final answer go out in order, never interleaved.
  let chain = Promise.resolve();
  const serial = task => {
    const next = chain.then(task, task);
    chain = next.catch(() => {});
    return next;
  };
  const trace = message => verbose && log(`[VERBOSE] /github-limit-status: ${message}`);
  const replyOptions = replyToMessageId ? { reply_to_message_id: replyToMessageId } : {};
  const edit = (message, text, options = {}) => {
    const { reply_to_message_id: _ignored, ...editOptions } = options;
    return safeEditMessageText(ctx.telegram, message.chat.id, message.message_id, undefined, text, { parse_mode: 'Markdown', verbose, ...editOptions });
  };

  const observer = event =>
    serial(async () => {
      if (event?.phase !== 'resumed') waits++;
      const text = formatGitHubLimitWaitMessage(event, { subject: currentSubject, locale, now: now() });
      const target = existingMessage || ownMessage;
      if (target) {
        trace(`${event?.phase} -> edit message ${target.message_id}`);
        await edit(target, text);
        return;
      }
      if (event?.phase === 'resumed') return; // nothing on screen to update
      trace(`${event?.phase} -> new message`);
      ownMessage = await safeReply(ctx, text, replyOptions);
    });

  const reply = (text, options = {}) =>
    serial(async () => {
      const message = ownMessage;
      if (!message) return safeReply(ctx, text, options);
      ownMessage = null; // the next wait (a batch's next link) gets a new message
      try {
        trace(`answer replaces message ${message.message_id}`);
        await edit(message, text, options);
        return message;
      } catch (error) {
        trace(`replacing message ${message.message_id} failed (${error?.message || error}); replying instead`);
        return safeReply(ctx, text, options);
      }
    });

  // The command ended without answering through `reply` (it replied some
  // other way, or failed): the wait message must not keep promising an update.
  const finish = () =>
    serial(async () => {
      const message = ownMessage;
      if (!message) return;
      ownMessage = null;
      const subjectText = currentSubject ? escapeMarkdown(currentSubject) : t('telegram.github_limit_subject_default', {}, { locale });
      trace(`command finished -> close message ${message.message_id}`);
      try {
        await edit(message, t('telegram.github_limit_finished', { subject: subjectText }, { locale }));
      } catch (error) {
        trace(`closing message ${message.message_id} failed: ${error?.message || error}`);
      }
    });

  return {
    observer,
    run: fn => withGitHubRateLimitWaitObserver(observer, fn),
    reply,
    finish,
    isShowingWait: () => ownMessage !== null,
    waitCount: () => waits,
    setSubject: value => {
      currentSubject = value || null;
    },
  };
};

/**
 * Run a command handler with a reporter observing its GitHub waits. The
 * reporter is kept on `ctx.state.githubLimitStatus` so the code that finally
 * answers the command can replace the wait message ({@link getGitHubLimitStatus}).
 *
 * @template T
 * @param {object} ctx - Telegraf context.
 * @param {(ctx: object, ...rest: unknown[]) => T} handler
 * @param {object} [options] - forwarded to {@link createGitHubLimitStatusReporter}.
 * @returns {T}
 */
export const runWithGitHubLimitStatus = (ctx, handler, options = {}) => {
  const reporter = createGitHubLimitStatusReporter({ ctx, replyToMessageId: ctx?.message?.message_id ?? null, ...options });
  if (ctx && typeof ctx === 'object') {
    if (!ctx.state || typeof ctx.state !== 'object') ctx.state = {};
    ctx.state.githubLimitStatus = reporter;
  }
  return reporter.run(async () => {
    try {
      return await handler(ctx);
    } finally {
      await reporter.finish();
    }
  });
};

/**
 * Run the work a command hands off once it has answered (a started session,
 * the queue) outside the reporter's scope; see withoutGitHubRateLimitWaitObservers.
 */
export const runAfterGitHubChecks = fn => withoutGitHubRateLimitWaitObservers(fn);

/** The reporter {@link runWithGitHubLimitStatus} attached to `ctx`, if any. */
export const getGitHubLimitStatus = ctx => ctx?.state?.githubLimitStatus || null;

/**
 * Answer a command: through its limit-status reporter when it has one (so a
 * wait message on screen becomes the answer), otherwise as a normal reply.
 *
 * @param {object} ctx
 * @param {string} text
 * @param {object} [options]
 * @param {Function} [safeReply]
 */
export const replyAfterGitHubChecks = (ctx, text, options = {}, safeReply = defaultSafeReply) => {
  const reporter = getGitHubLimitStatus(ctx);
  return reporter ? reporter.reply(text, options) : safeReply(ctx, text, options);
};

export default { createGitHubLimitStatusReporter, formatGitHubLimitWaitMessage, formatUtcMinute, runWithGitHubLimitStatus, getGitHubLimitStatus, replyAfterGitHubChecks, runAfterGitHubChecks };
