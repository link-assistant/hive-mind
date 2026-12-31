// Record intent before each destructive or non-idempotent Actions request.
// Only an accepted cancellation can confer permission to restore coverage.
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function cancellationJournal(repo, path) {
  if (!path) {
    const dir = join(homedir(), '.hive-mind', 'dependabot');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    path = join(dir, 'actions.sqlite');
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS requests(repo TEXT,branch TEXT,sha TEXT,pr INTEGER,id INTEGER,attempt INTEGER,state TEXT,
 PRIMARY KEY(repo,id,attempt));`);
  const key = item => [repo, item.id, item.attempt];
  return {
    close: () => db.close(),
    reserve: (entry, item) => db.prepare('INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?,?,?)').run(repo, entry.baseRefName, entry.mergeCi.sha, entry.number, item.id, item.attempt, 'cancelling').changes,
    move: (item, from, to) => db.prepare('UPDATE requests SET state=? WHERE repo=? AND id=? AND attempt=? AND state=?').run(to, ...key(item), from).changes,
    supersede: entry => db.prepare("UPDATE requests SET state='superseded' WHERE repo=? AND branch=? AND sha=? AND state='owned'").run(repo, entry.baseRefName, entry.mergeCi.sha),
    pending: () => db.prepare("SELECT * FROM requests WHERE repo=? AND state IN ('cancelling','owned','rerunning')").all(repo),
  };
}

import { parentPort, workerData } from 'node:worker_threads';

const journal = await cancellationJournal(workerData.repo, workerData.path);
parentPort.on('message', ({ operation, args }) => {
  const value = journal[operation](...args);
  parentPort.postMessage(value);
  if (operation === 'close') parentPort.close();
});
parentPort.postMessage('ready');
