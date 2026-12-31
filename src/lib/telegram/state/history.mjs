// Optional trusted archive of original Bot API updates. Telegram getUpdates
// cannot query chat history. Never synthesize an update from quoted text,
// a user account, an ID jump, or a manager log.
import { boundedProbe } from '../../runtime/probe-deadline.mjs';

export function historyReader(db, now, capture, transaction) {
  db.exec('CREATE TABLE IF NOT EXISTS archive_pages(bot INTEGER,chat INTEGER,topic INTEGER,high INTEGER,checked INTEGER,PRIMARY KEY(bot,chat,topic))');
  db.exec('CREATE TABLE IF NOT EXISTS history_boundaries(bot INTEGER PRIMARY KEY,first INTEGER)');
  // A later archive scan can outlive both receipt and edit retention.
  // Remember only the retired message key, never its text or sender.
  db.exec(`CREATE TABLE IF NOT EXISTS retired_messages(bot INTEGER,chat INTEGER,msg INTEGER,
    PRIMARY KEY(bot,chat,msg)) WITHOUT ROWID;
    -- Legacy retired IDs lost their route. Keep them as conservative
    -- tombstones across all connections, and scope new ones precisely.
    CREATE TABLE IF NOT EXISTS retired_routes(bot INTEGER,chat INTEGER,msg INTEGER,connection TEXT,
      PRIMARY KEY(bot,chat,msg,connection)) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS retire_message BEFORE DELETE ON telegram_events
    WHEN old.kind IN ('message','edited_message') AND old.chat IS NOT NULL AND old.msg IS NOT NULL BEGIN
      INSERT OR IGNORE INTO retired_routes VALUES(old.bot,old.chat,old.msg,
        coalesce((SELECT business FROM telegram_routes WHERE bot=old.bot AND id=old.id),''));
    END;
    CREATE TRIGGER IF NOT EXISTS retire_edit AFTER DELETE ON edits BEGIN
      INSERT OR IGNORE INTO retired_routes VALUES(old.bot,old.chat,old.msg,old.connection);
    END;
    CREATE TRIGGER IF NOT EXISTS retire_command AFTER DELETE ON receipts BEGIN
      INSERT OR IGNORE INTO retired_routes VALUES(old.bot,old.chat,old.msg,old.connection);
    END;
    CREATE INDEX IF NOT EXISTS captured_message ON telegram_events(bot,chat,msg);`);
  const known = db.prepare(`SELECT 1 FROM retired_messages WHERE bot=$bot AND chat=$chat AND msg=$msg
    UNION ALL SELECT 1 FROM retired_routes WHERE bot=$bot AND chat=$chat AND msg=$msg AND connection=$connection
    UNION ALL SELECT 1 FROM edits WHERE bot=$bot AND chat=$chat AND msg=$msg AND connection=$connection
    UNION ALL SELECT 1 FROM telegram_events LEFT JOIN telegram_routes USING(bot,id) WHERE bot=$bot AND chat=$chat AND msg=$msg AND coalesce(business,'')=$connection AND kind IN ('message','edited_message')
    UNION ALL SELECT 1 FROM receipts WHERE bot=$bot AND chat=$chat AND msg=$msg AND connection=$connection LIMIT 1`);
  // Migrate existing stores before any new polling checkpoint can move.
  db.exec('INSERT OR IGNORE INTO history_boundaries SELECT bot,at FROM checkpoints');
  return async (bot, username, read, allowed, signal) => {
    const checkpoint = db.prepare('SELECT at FROM checkpoints WHERE bot=?').get(bot);
    if (!checkpoint) return;
    db.prepare('INSERT OR IGNORE INTO history_boundaries VALUES(?,?)').run(bot, checkpoint.at);
    const first = db.prepare('SELECT first FROM history_boundaries WHERE bot=?').get(bot).first;
    // Only an archive read can advance archive coverage. The largest
    // processed ID says nothing about earlier unseen updates.
    for (const { chat, topic } of read.scopes?.(bot) ?? []) {
      if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(topic) || topic < 0) throw new Error('Invalid archive scope');
      db.prepare('INSERT OR IGNORE INTO archive_pages VALUES(?,?,?,0,0)').run(bot, chat, topic);
    }
    const topics = db
      .prepare(
        `WITH topics AS (
      SELECT chat,topic FROM telegram_events WHERE bot=? AND chat IS NOT NULL
      UNION SELECT chat,topic FROM processed WHERE bot=?
      UNION SELECT chat,topic FROM archive_pages WHERE bot=?)
      SELECT t.chat,t.topic,coalesce(h.high,0) AS high,h.checked FROM topics t
      LEFT JOIN archive_pages h ON h.bot=? AND h.chat=t.chat AND h.topic=t.topic
      ORDER BY h.checked,t.chat,t.topic LIMIT 4`
      )
      .all(bot, bot, bot, bot);
    for (const { chat, topic, high, checked } of topics) {
      const scope = { chat: { id: chat }, message: { message_thread_id: topic || undefined } };
      // Rotate denied or unavailable scopes too. A few stale chats must
      // not starve later authorized pages.
      db.prepare('INSERT INTO archive_pages VALUES(?,?,?,?,?) ON CONFLICT(bot,chat,topic) DO UPDATE SET checked=excluded.checked').run(bot, chat, topic, high, now());
      // eslint-disable-next-line no-await-in-loop -- check authorization before fetching any messages
      if (!(await allowed(scope))) continue;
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
      const ids = new Set();
      let next = high;
      for (const entry of page) {
        const message = entry?.message;
        const id = message?.message_id;
        // eslint-disable-next-line no-await-in-loop -- verify the scope of each message before persisting the page
        if (!Number.isSafeInteger(id) || id <= 0 || message.chat?.id !== chat || (message.message_thread_id || 0) !== topic || !Number.isSafeInteger(message.date) || !(await allowed({ chat: message.chat, message }))) throw new Error('History outside authorized scope');
        if (message.edit_date || message.date < Math.floor(first / 1000) || message.date > Math.floor(now() / 1000) || !Number.isSafeInteger(entry.update_id)) throw new Error('Unverified message revision or age');
        if (ids.has(entry.update_id)) throw new Error('History identity changed');
        ids.add(entry.update_id);
        const prior = db.prepare('SELECT chat,topic,msg,business FROM telegram_events LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND id=?').get(bot, entry.update_id);
        if (prior && (prior.chat !== chat || prior.topic !== topic || prior.msg !== id || prior.business !== (message.business_connection_id ?? null))) throw new Error('History identity changed');
        const seen = db.prepare("SELECT id FROM telegram_events LEFT JOIN telegram_routes USING(bot,id) WHERE bot=? AND chat=? AND topic=? AND msg=? AND business IS ? AND kind='message'").get(bot, chat, topic, id, message.business_connection_id ?? null);
        if (seen && seen.id !== entry.update_id) throw new Error('History identity changed');
        if (id <= high && unresolved.includes(id)) continue;
        if (id <= next) throw new Error('Unexpected history order');
        next = id;
      }
      if (!page.length) {
        // Restart a bounded sweep at the end. A signed page may acquire
        // an older record after a previous pass, including during outages.
        if (high && checked != null) db.prepare('UPDATE archive_pages SET high=0 WHERE bot=? AND chat=? AND topic=? AND high=?').run(bot, chat, topic, high);
        continue;
      }
      transaction(() => {
        // Recheck under the writer lock. Another receiver can have
        // processed or retired this same message during the archive read.
        const unseen = page.filter(({ message }) => !known.get({ bot, chat, msg: message.message_id, connection: message.business_connection_id ?? '' }));
        if (unseen.length) capture(bot, unseen, username, true);
        db.prepare('INSERT INTO archive_pages VALUES(?,?,?,?,?) ON CONFLICT(bot,chat,topic) DO UPDATE SET high=max(high,excluded.high),checked=excluded.checked').run(bot, chat, topic, next, now());
      });
    }
  };
}
