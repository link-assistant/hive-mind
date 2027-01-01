import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';

// Called in a write transaction for both automatic and operator requeue.
// The reservation is unique to the attempt. An older shutdown snapshot
// must never authorize another attempt, even for the same queue item.
export function checkInterruptedStart(db, tasks, row) {
  const task = tasks[row.queue];
  if (row.state !== 'launching' || task?.source !== 'queue' || task.status !== 'waiting' || !task.shutdownInterrupted || !task.interruptedReservation || row.reason !== 'preparing ' + task.interruptedReservation) return 'No matching pre-dispatch shutdown reservation';
  if (!task.url || !task.args?.length || task.executionUuid || (row.session && row.session !== task.sessionName)) return 'Request or session identity unavailable';
  if (row.chat !== task.chatId || row.topic !== (task.messageThreadId ?? 0) || (task.replyToMessageId != null && row.msg !== task.replyToMessageId)) return 'Telegram route changed';
  if (task.sessionName && Object.values(tasks).some(other => other !== task && other.sessionName === task.sessionName)) return 'Session already tracked';
  if (db.prepare('SELECT 1 FROM receipts WHERE rowid<>? AND (queue=? OR session=?) LIMIT 1').get(row.rowid, row.queue, task.sessionName ?? null)) return 'Conflicting intake receipt';
  if (db.prepare('SELECT 1 FROM receipt_launches WHERE (receipt=? AND execution IS NOT NULL) OR session=? LIMIT 1').get(row.rowid, task.sessionName ?? null)) return 'Launch history requires inspection';
  return null;
}

export async function recoverInterruptedStart({ dir, snapshot, session, apply = false }) {
  if (!snapshot.exists || snapshot.consistent === false || snapshot.errors?.length) throw new Error('Missing or conflicting bot state. Inspect the state stores before retry.');
  const tasks = snapshot.state.tasks;
  const path = join(dir, 'telegram-intake.sqlite');
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular intake database');
  const db = new DatabaseSync(path, { readOnly: !apply });
  try {
    db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const matches = Object.entries(tasks).filter(([, task]) => task.sessionName === session);
    const queue = matches.length === 1 ? matches[0][0] : null;
    const rows = db.prepare('SELECT rowid,chat,topic,msg,state,queue,session,reason FROM receipts WHERE queue=? OR session=? LIMIT 2').all(queue, session);
    const row = rows[0];
    const blocker = !queue || rows.length !== 1 || row.queue !== queue ? 'Missing or conflicting session and intake records' : checkInterruptedStart(db, tasks, row);
    if (apply && !blocker) {
      const updated = db.prepare("UPDATE receipts SET state='queued',session=NULL,reason='shutdown before dispatch' WHERE rowid=? AND state='launching' AND reason=?").run(row.rowid, row.reason);
      if (updated.changes !== 1) throw new Error('Reservation changed');
      db.exec('COMMIT');
    }
    return { session, queue, state: rows.length === 1 ? row.state : 'unknown', blocker, requeued: apply && !blocker, next: blocker ? 'Inspect task history and remote effects before retry' : apply ? 'Await bot queue restoration' : 'Repeat with --apply to requeue on restoration' };
  } finally {
    db.close();
  }
}
