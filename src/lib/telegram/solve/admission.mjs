// A batch has one card in preflight at a time. Transfer it to the queue
// only after admission. A rejected batch target leaves it for the next
// target or the final summary. Intake must not record a placeholder as a
// delivered command result while a launch is still pending.
import { t } from '../../i18n/i18n.mjs';
import { beginTaskProgress, updateProgress } from '../progress.mjs';
import { safeReply } from '../messages/telegram-safe-reply.mjs';

export function admissionProgress(ctx, locale, { reply = safeReply, edit } = {}) {
  let pending;
  const options = { fallbackLocale: locale };
  return {
    async checking() {
      pending ??= await beginTaskProgress(ctx, t('telegram.solve_checking', {}, { locale }), options, reply);
    },
    async queued(text) {
      const card = pending;
      pending = null;
      if (!card) return beginTaskProgress(ctx, text, options, reply);
      if (!card.message_id) return card;
      await updateProgress(ctx, card, text, options, { taskCard: true, edit, reply, stage: 'progress', signal: AbortSignal.timeout(5000) });
      return card;
    },
    async finish(text) {
      const card = pending;
      pending = null;
      if (!card) return reply(ctx, text, { reply_to_message_id: ctx.message.message_id });
      return updateProgress(ctx, card, text, options, { taskCard: true, edit, reply });
    },
  };
}
