// Optional trusted archive of original Bot API updates. Telegram getUpdates
// cannot query chat history. Never synthesize an update from quoted text,
// a user account, an ID jump, or a manager log.
import { boundedProbe } from '../../runtime/probe-deadline.mjs';

export function historyReader(db, now, capture, transaction) {
  db.exec('CREATE TABLE IF NOT EXISTS history_pages(bot INTEGER,chat INTEGER,topic INTEGER,high INTEGER,checked INTEGER,PRIMARY KEY(bot,chat,topic))');
  db.exec('CREATE TABLE IF NOT EXISTS history_boundaries(bot INTEGER PRIMARY KEY,first INTEGER)');
  return async (bot, username, read, allowed, signal) => {
    const checkpoint = db.prepare('SELECT at FROM checkpoints WHERE bot=?').get(bot);
    if (!checkpoint) return;
    db.prepare('INSERT OR IGNORE INTO history_boundaries VALUES(?,?)').run(bot, checkpoint.at);
    const first = db.prepare('SELECT first FROM history_boundaries WHERE bot=?').get(bot).first;
    const topics = db
      .prepare(
        `WITH topics AS (SELECT chat,topic FROM processed WHERE bot=? UNION SELECT chat,topic FROM receipts WHERE bot=?)
    SELECT t.chat,t.topic,coalesce(h.high,p.msg,0) AS high FROM topics t
    LEFT JOIN processed p ON p.bot=? AND p.chat=t.chat AND p.topic=t.topic
    LEFT JOIN history_pages h ON h.bot=? AND h.chat=t.chat AND h.topic=t.topic
    ORDER BY h.checked,t.chat,t.topic LIMIT 4`
      )
      .all(bot, bot, bot, bot);
    for (const { chat, topic, high } of topics) {
      const scope = { chat: { id: chat }, message: { message_thread_id: topic || undefined } };
      // Rotate denied or unavailable scopes too. A few stale chats must
      // not starve later authorized pages.
      db.prepare('INSERT INTO history_pages VALUES(?,?,?,?,?) ON CONFLICT(bot,chat,topic) DO UPDATE SET checked=excluded.checked').run(bot, chat, topic, high, now());
      if (!allowed(scope)) continue;
      const unresolved = db
        .prepare("SELECT msg FROM receipts WHERE bot=? AND chat=? AND topic=? AND msg<=? AND state IN ('pending','routing','reading','claimed','launching','ambiguous') ORDER BY msg LIMIT 50")
        .all(bot, chat, topic, high)
        .map(row => row.msg);
      const deadline = AbortSignal.timeout(5000);
      const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline;
      // The adapter returns one oldest-first page of unseen messages plus
      // the requested unresolved IDs. Advance only after receipt persistence.
      // eslint-disable-next-line no-await-in-loop -- one bounded archive request at a time
      const page = await boundedProbe('Telegram authorized history', () => read({ bot, chat, topic, after: high, unresolved, limit: 100, signal: attempt }), attempt);
      if (!Array.isArray(page) || page.length > 100) throw new Error('Invalid history page');
      let next = high;
      for (const entry of page) {
        const message = entry?.message;
        const id = message?.message_id;
        if (!Number.isSafeInteger(id) || message.chat?.id !== chat || (message.message_thread_id || 0) !== topic || !Number.isSafeInteger(message.date) || !allowed({ chat: message.chat, message })) throw new Error('History outside authorized scope');
        if (message.edit_date || message.date < Math.floor(first / 1000) || message.date > Math.floor(now() / 1000) || !Number.isSafeInteger(entry.update_id)) throw new Error('Unverified message revision or age');
        const prior = db.prepare('SELECT chat,topic,msg FROM telegram_events WHERE bot=? AND id=?').get(bot, entry.update_id);
        if (prior && (prior.chat !== chat || prior.topic !== topic || prior.msg !== id)) throw new Error('History identity changed');
        if (id <= high && unresolved.includes(id)) continue;
        if (id <= next) throw new Error('Unexpected history order');
        next = id;
      }
      if (!page.length) continue;
      transaction(() => {
        capture(bot, page, username, true);
        db.prepare('INSERT INTO history_pages VALUES(?,?,?,?,?) ON CONFLICT(bot,chat,topic) DO UPDATE SET high=max(high,excluded.high),checked=excluded.checked').run(bot, chat, topic, next, now());
      });
    }
  };
}
