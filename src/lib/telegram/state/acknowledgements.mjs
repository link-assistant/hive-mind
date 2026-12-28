import { randomUUID } from 'node:crypto';

// Recipient acknowledgement is optional and independent of Telegram's API
// receipt. Only the original sender in the original chat can confirm.
export function acknowledgementStore(db, now) {
  db.exec('CREATE TABLE IF NOT EXISTS acknowledgements(token TEXT PRIMARY KEY,bot INTEGER,chat INTEGER,sender INTEGER,message INTEGER,state TEXT,next INTEGER,attempts INTEGER DEFAULT 0)');
  async function request(ctx, text, { remindAfterMs = 3600000 } = {}) {
    if (!Number.isSafeInteger(ctx.from?.id) || !ctx.message || !ctx.chat || !Number.isSafeInteger(remindAfterMs) || remindAfterMs < 60000) throw new Error('Invalid acknowledgement request');
    const token = 'hm:' + randomUUID();
    db.prepare("INSERT INTO acknowledgements VALUES(?,?,?,?,NULL,'sending',?,0)").run(token, ctx.botInfo.id, ctx.chat.id, ctx.from.id, now() + remindAfterMs);
    const response = await ctx.reply(text, { message_thread_id: ctx.message.message_thread_id, reply_to_message_id: ctx.message.message_id, reply_markup: { inline_keyboard: [[{ text: 'Acknowledge', callback_data: token }]] } });
    if (response?.message_id) db.prepare("UPDATE acknowledgements SET state='waiting',message=? WHERE token=? AND state='sending'").run(response.message_id, token);
    return response;
  }
  async function receive(ctx) {
    const query = ctx.callbackQuery;
    const accepted = db.prepare("UPDATE acknowledgements SET state='acknowledged',message=?,next=? WHERE token=? AND bot=? AND chat=? AND sender=? AND (message IS NULL OR message=?)").run(query.message.message_id, now(), query.data, ctx.botInfo.id, query.message.chat.id, query.from.id, query.message.message_id).changes;
    await ctx.answerCbQuery(accepted ? 'Acknowledged' : 'This acknowledgement is for another recipient.');
  }
  async function remind(bot, call, signal) {
    for (const row of db.prepare("SELECT * FROM acknowledgements WHERE bot=? AND state='waiting' AND next<=? LIMIT 5").all(bot, now())) {
      if (signal?.aborted) return;
      if (!db.prepare("UPDATE acknowledgements SET attempts=attempts+1,next=?,state=CASE WHEN attempts>=2 THEN 'escalated' ELSE state END WHERE token=? AND state='waiting' AND next=?").run(now() + 3600000, row.token, row.next).changes) continue;
      if (row.attempts >= 2) continue;
      // Edit the verified card. Repeating a reminder never resends the
      // command or creates an additional notification with unknown outcome.
      // eslint-disable-next-line no-await-in-loop -- serialize reminders
      await call('editMessageReplyMarkup', { chat_id: row.chat, message_id: row.message, reply_markup: { inline_keyboard: [[{ text: 'Reminder ' + (row.attempts + 1) + ' · Acknowledge', callback_data: row.token }]] } }, { signal }).catch(() => console.warn('[intake] Acknowledgement reminder unavailable'));
    }
  }
  return { request, receive, remind };
}
