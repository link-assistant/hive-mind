import console from 'node:console';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const [, , directory, task] = process.argv;
// Called by resume.sh only on a disposable Codex installation. Do not
// repack the operator's database if invoked with a wrong directory.
if (task) {
  assert.ok(['one', 'two'].includes(task));
  assert.ok(realpathSync(directory).endsWith('/.codex/.hive-mind-sqlite-forks/' + task + '/work'));
}
const now = Date.now();
for (const name of readdirSync(directory).filter(file => file.endsWith('.sqlite'))) {
  const db = new DatabaseSync(join(directory, name), { readOnly: !task });
  try {
    if (task) {
      // Repack only the disposable copies, so all stock schemas exercise
      // the merge path even if resuming the fixture made no logical edits.
      db.exec('VACUUM');
      if (name.startsWith('queue_')) db.prepare("INSERT INTO queued_items (id,thread_id,payload_json,queue_order,created_at_ms,updated_at_ms) VALUES(?, 'fixture', '{}', 0,?,?)").run(task, now, now);
      if (name.startsWith('logs_')) db.prepare("INSERT INTO logs(ts,ts_nanos,level,target,feedback_log_body) VALUES(?,1,'INFO','fixture',?)").run(Math.floor(now / 1000), task);
    } else {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      if (name.startsWith('queue_')) {
        const queue = db
          .prepare("SELECT id,queue_order FROM queued_items WHERE thread_id='fixture' ORDER BY queue_order")
          .all()
          .map(row => Object.values(row));
        console.log('queue', queue);
        assert.deepEqual(queue, [
          ['one', 0],
          ['two', 1],
        ]);
        assert.equal(db.prepare("SELECT revision FROM queued_thread_revisions WHERE thread_id='fixture'").get().revision, 2);
      }
      if (name.startsWith('logs_')) {
        const logs = db
          .prepare("SELECT feedback_log_body FROM logs WHERE target='fixture' ORDER BY id")
          .all()
          .map(row => row.feedback_log_body);
        console.log('logs', logs);
        assert.deepEqual(logs, ['one', 'two']);
      }
    }
  } finally {
    db.close();
  }
}
