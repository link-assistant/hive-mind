// Telegram assigns independent update IDs to each bot. Only a shared, durable
// record for the same group message can authorize dispatch in a peer group.
export function peerOwnership(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_commands(
      bot INTEGER,id INTEGER,chat INTEGER,msg INTEGER,business TEXT,
      owner INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(bot,id));
    CREATE INDEX IF NOT EXISTS by_message ON peer_commands(chat,msg,business);
    CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON peer_commands(chat,msg,business) WHERE owner=1;
    -- A delayed peer or an authorized archive can surface the message
    -- after receipt cleanup. Preserve only its route, never the payload.
    CREATE TABLE IF NOT EXISTS retired_peer_commands(
      chat INTEGER,msg INTEGER,business TEXT,PRIMARY KEY(chat,msg,business));
    CREATE TRIGGER IF NOT EXISTS retire_peer_owner BEFORE DELETE ON receipts
    WHEN NOT (old.state='rejected' AND coalesce(old.reason,'')='policy') BEGIN
      INSERT OR IGNORE INTO retired_peer_commands
        SELECT chat,msg,business FROM peer_commands
        WHERE bot=old.bot AND id=old.id AND owner=1;
    END;
    CREATE TRIGGER IF NOT EXISTS expire_peer_command AFTER DELETE ON receipts BEGIN
      DELETE FROM peer_commands WHERE bot=old.bot AND id=old.id;
    END;`);
  const register = db.prepare('INSERT OR IGNORE INTO peer_commands(bot,id,chat,msg,business) VALUES(?,?,?,?,?)');
  const retired = db.prepare('SELECT 1 FROM retired_peer_commands WHERE chat=? AND msg=? AND business=?');
  const peers = db.prepare(`SELECT bot,id,owner,state,reason,sender,topic,intent,attempts FROM peer_commands p JOIN receipts r USING(bot,id)
    WHERE p.chat=? AND p.msg=? AND p.business=?`);
  return {
    capture(bot, id, m) {
      register.run(bot, id, m.chat.id, m.message_id, m.business_connection_id ?? '');
    },
    elect(bot, row, business, known) {
      return transaction(() => {
        const entries = peers.all(row.chat, row.msg, business ?? '');
        const current = entries.find(entry => entry.bot === bot && entry.id === row.id);
        if (!current || current.state !== 'routing' || current.attempts !== row.attempts + 1) return 'stale';
        if (retired.get(row.chat, row.msg, business ?? '')) return 'other';
        const previous = entries.find(entry => entry.owner);
        if (previous && previous !== current) {
          if (previous.state === 'rejected' && previous.reason === 'policy') db.prepare('UPDATE peer_commands SET owner=0 WHERE bot=? AND id=?').run(previous.bot, previous.id);
          else return ['routing', 'pending'].includes(previous.state) ? 'wait' : 'other';
        }
        // Membership alone cannot establish that another installation will
        // honour our claim. Require its matching receipt in this journal.
        const missing = known.filter(id => !entries.some(entry => entry.bot === id && entry.topic === row.topic && entry.sender === row.sender && entry.intent === row.intent));
        if (missing.length && !previous && missing.some(id => id < bot)) return 'external';
        db.prepare('UPDATE peer_commands SET owner=1 WHERE bot=? AND id=?').run(bot, row.id);
        return missing.length ? 'uncoordinated' : 'owner';
      });
    },
  };
}
