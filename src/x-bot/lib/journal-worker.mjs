import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';

const { directory, botId, dryRun, sinceId } = workerData;
const db = new DatabaseSync(join(directory, `x-bot-${botId}${dryRun ? '-dry-run' : ''}.sqlite`), { timeout: 5000 });
db.exec(`
    CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY, since_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cooldown (author TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pending (mention TEXT PRIMARY KEY, task TEXT UNIQUE NOT NULL);
  `);
db.prepare('INSERT OR IGNORE INTO cursor VALUES (1, ?)').run(sinceId);
const cursor = () => db.prepare('SELECT since_id FROM cursor').get().since_id;

function claim(mention, url, time) {
  db.exec('BEGIN IMMEDIATE');
  try {
    let accepted = false;
    if (BigInt(mention.id) > BigInt(cursor())) {
      db.prepare('UPDATE cursor SET since_id = ?').run(mention.id);
      if (url) {
        db.prepare('DELETE FROM cooldown WHERE expires <= ?').run(time);
        accepted = db.prepare('INSERT OR IGNORE INTO cooldown VALUES (?, ?)').run(mention.author_id, time + 3600000).changes === 1;
      }
    }
    db.exec('COMMIT');
    return accepted;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const journal = {
  close: () => db.close(),
  cursor,
  claim,
  record: (mention, task) => db.prepare('INSERT INTO pending VALUES (?, ?)').run(mention, task).changes,
  pending: () => db.prepare('SELECT * FROM pending').all(),
  remove: mention => db.prepare('DELETE FROM pending WHERE mention = ?').run(mention).changes,
};
parentPort.on('message', ({ operation, args }) => {
  try {
    parentPort.postMessage(journal[operation](...args));
  } catch (error) {
    // A busy writer may be gone by the next poll. No automatic write retry.
    parentPort.postMessage(error);
  }
  if (operation === 'close') parentPort.close();
});
parentPort.postMessage('ready');
