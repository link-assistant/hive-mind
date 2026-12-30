import { matchesMessage } from './receipt-proof.mjs';
import { randomUUID } from 'node:crypto';

// Recovery may finish sending after the originating handler exits.
export function bindAcknowledgement(db, bot, token, payload, message) {
  db.prepare(
    `UPDATE acknowledgements SET state='waiting',message=?
    WHERE token=? AND bot=? AND chat=? AND state='sending'
    AND EXISTS(SELECT 1 FROM acknowledgement_routes r WHERE r.token=acknowledgements.token
      AND r.topic=? AND r.business IS ? AND r.reply=?)`
  ).run(message, token, bot, payload.chat_id, payload.message_thread_id ?? 0, payload.business_connection_id ?? null, payload.reply_parameters?.message_id ?? payload.reply_to_message_id ?? null);
}

// Recipient acknowledgement is optional and independent of Telegram's API
// receipt. Only the original sender in the original chat can confirm.
export function acknowledgementStore(db, now, transaction) {
  db.exec('CREATE TABLE IF NOT EXISTS acknowledgements(token TEXT PRIMARY KEY,bot INTEGER,chat INTEGER,sender INTEGER,message INTEGER,state TEXT,next INTEGER,attempts INTEGER DEFAULT 0)');
  db.exec(`CREATE TABLE IF NOT EXISTS acknowledgement_routes(token TEXT PRIMARY KEY,topic INTEGER,business TEXT,reply INTEGER);
    CREATE TRIGGER IF NOT EXISTS forget_acknowledgement_route AFTER DELETE ON acknowledgements BEGIN
    DELETE FROM acknowledgement_routes WHERE token=old.token;
    END;`);
  async function request(ctx, text, { remindAfterMs = 3600000 } = {}) {
    if (!Number.isSafeInteger(ctx.from?.id) || !ctx.message || !ctx.chat || !Number.isSafeInteger(remindAfterMs) || remindAfterMs < 60000) throw new Error('Invalid acknowledgement request');
    const token = 'hm:' + randomUUID();
    const { business_connection_id: business, message_thread_id: topic } = ctx.message;
    transaction(() => {
      db.prepare("INSERT INTO acknowledgements VALUES(?,?,?,?,NULL,'sending',?,0)").run(token, ctx.botInfo.id, ctx.chat.id, ctx.from.id, now() + remindAfterMs);
      db.prepare('INSERT INTO acknowledgement_routes VALUES(?,?,?,?)').run(token, topic ?? 0, business ?? null, ctx.message.message_id);
    });
    const target = { ...(business && { business_connection_id: business }), message_thread_id: topic, reply_to_message_id: ctx.message.message_id };
    const response = await ctx.reply(text, { ...target, reply_markup: { inline_keyboard: [[{ text: 'Acknowledge', callback_data: token }]] } });
    if (matchesMessage(response, { ...target, text, chat_id: ctx.chat.id }, false, 'sendMessage', ctx.botInfo.id)) bindAcknowledgement(db, ctx.botInfo.id, token, { ...target, chat_id: ctx.chat.id }, response.message_id);
    return response;
  }
  async function receive(ctx) {
    const query = ctx.callbackQuery;
    const accepted = db
      .prepare(
        `UPDATE acknowledgements SET state='acknowledged',next=?
      WHERE token=? AND bot=? AND chat=? AND sender=? AND message=?
      AND coalesce((SELECT topic FROM acknowledgement_routes WHERE token=acknowledgements.token),0)=?
      AND (SELECT business FROM acknowledgement_routes WHERE token=acknowledgements.token) IS ?`
      )
      .run(now(), query.data, ctx.botInfo.id, query.message.chat.id, query.from.id, query.message.message_id, query.message.message_thread_id ?? 0, query.message.business_connection_id ?? null).changes;
    await ctx.answerCbQuery(accepted ? 'Acknowledged' : 'This acknowledgement is for another recipient.');
  }
  async function remind(bot, call, signal) {
    for (const row of db.prepare("SELECT * FROM acknowledgements LEFT JOIN acknowledgement_routes USING(token) WHERE bot=? AND state='waiting' AND next<=? LIMIT 5").all(bot, now())) {
      if (signal?.aborted) return;
      if (!db.prepare("UPDATE acknowledgements SET attempts=attempts+1,next=?,state=CASE WHEN attempts>=2 THEN 'escalated' ELSE state END WHERE token=? AND state='waiting' AND next=?").run(now() + 3600000, row.token, row.next).changes) continue;
      if (row.attempts >= 2) continue;
      // Edit the verified card. Repeating a reminder never resends the
      // command or creates an additional notification with unknown outcome.
      // eslint-disable-next-line no-await-in-loop -- serialize reminders
      await call('editMessageReplyMarkup', { chat_id: row.chat, ...(row.business && { business_connection_id: row.business }), message_id: row.message, reply_markup: { inline_keyboard: [[{ text: 'Reminder ' + (row.attempts + 1) + ' · Acknowledge', callback_data: row.token }]] } }, { signal }).catch(() => console.warn('[intake] Acknowledgement reminder unavailable'));
    }
  }
  return { request, receive, remind };
}
