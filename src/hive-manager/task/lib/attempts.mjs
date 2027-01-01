// Polling and offline reporting share attempt validation. Keep this module
// independent of report collectors that open SQLite databases.
import { HiveManagerError } from '../../lib/error.mjs';

export function latestAttempt(task) {
  return (
    task.attempt?.number ??
    Math.max(
      (Number(task.options?.resumeCount) || 0) + (Number(task.options?.recoveryAttempts) || 0) + 1,
      (task.attemptHistory || []).reduce((n, a) => Math.max(n, (a?.number || 0) + 1), 1)
    )
  );
}

export function taskAttempts(task) {
  const number = latestAttempt(task);
  const history = Array.isArray(task.attemptHistory) ? task.attemptHistory : [];
  if (!Number.isSafeInteger(number) || number < 1) throw new HiveManagerError('INVALID_INPUT', 'Invalid current attempt number.');
  const attempts = new Map();
  for (const attempt of history) {
    if (!Number.isSafeInteger(attempt?.number) || attempt.number < 1 || attempt.number >= number || attempts.has(attempt.number)) throw new HiveManagerError('INVALID_INPUT', 'Invalid or duplicate historical attempt number.');
    attempts.set(attempt.number, { status: 'executed', ...attempt });
  }
  attempts.set(number, { ...task, exitEvidence: task.exitEvidence ?? task.options?.exitEvidence, number, startedAt: task.attempt?.startedAt ?? task.startTime, logOffset: task.attempt?.logOffset });
  return attempts;
}
