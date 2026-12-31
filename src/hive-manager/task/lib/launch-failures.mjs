import { persistenceWarning, startupFromJournal, gatedStartup } from '../../../lib/cli/tasks/launch-failure.mjs';

export const postStartFailure = 'Launch persistence failure (post-start)';
export const preContainerFailure = 'Launch failure (pre-container)';

// The launcher can report an unknown exit (-1) after stopping the container.
export function validIncidentExit(kind, code) {
  if (kind === postStartFailure && [null, -1, 0].includes(code)) return true;
  if (kind === preContainerFailure && code === null) return true;
  return Number.isSafeInteger(code) && code > 0;
}

// The bot records a session, while start-command reserves a different UUID.
// Keep the execution (including Docker's exit and log offsets) as the identity.
// A resume may have moved the failed launch into attemptHistory.
export function mergeLaunchFailures(tasks) {
  if (!tasks.some(task => task.status === 'launch-failed')) return tasks;
  const records = tasks.filter(task => task.status !== 'launch-failed');
  const ids = new Map(records.map((task, index) => [task.uuid, index]));
  const sessions = new Map();
  for (const [index, task] of records.entries()) {
    for (const name of [task.session, task.sessionName, task.options?.sessionName, task.attempt?.sessionName, ...(task.attemptHistory ?? []).map(a => a.sessionName)]) {
      if (name) sessions.set(name, sessions.has(name) && sessions.get(name) !== index ? null : index);
    }
  }

  const unmatched = new Map();
  for (const failure of tasks) {
    if (failure.status !== 'launch-failed') continue;
    const warning = persistenceWarning(failure.exitReason);
    const session = failure.session ?? failure.uuid;
    const startup = startupFromJournal({ ...failure, reason: failure.exitReason });
    // Only legacy session-only entries may fall back to a reusable name.
    const execution = warning?.uuid ?? (failure.uuid !== session ? failure.uuid : undefined);
    const index = execution ? ids.get(execution) : (ids.get(session) ?? sessions.get(session));
    if (index == null) {
      unmatched.set(execution ?? session, { ...failure, launchSession: session, ...(startup.stage && { startup }) });
      continue;
    }
    if (!warning && !gatedStartup(startup)) continue;
    const task = records[index];
    const fields = { ...(warning ? { exitReason: JSON.stringify(warning) } : { startup }), launchSession: session };
    const history = task.attemptHistory ?? [];
    const failedAt = Date.parse(failure.endTime);
    const currentStart = Date.parse(task.attempt?.startedAt ?? task.options?.resumedAt);
    const resumed = history.length || task.attempt?.number > 1 || task.options?.resumeCount > 0;
    if (resumed && (!Number.isFinite(failedAt) || !Number.isFinite(currentStart))) {
      records[index] = { ...task, launchAttribution: 'unconfirmed' };
      continue;
    }
    const historical = history.findLast(a => a.sessionName === session && !(Date.parse(a.startedAt) > failedAt));
    const resumedAfterFailure = currentStart > failedAt;
    if (historical && (resumedAfterFailure || task.options?.sessionName !== session)) {
      records[index] = { ...task, attemptHistory: history.map(a => (a === historical ? { ...a, ...fields } : a)) };
    } else if (resumedAfterFailure) {
      records[index] = { ...task, launchAttribution: 'unconfirmed' };
    } else {
      // The stop succeeded even if the second store write also failed.
      const stopped = task.status === 'executing' && task.options?.launchPending && warning?.running === false;
      records[index] = { ...task, ...fields, ...(stopped && { status: 'failed', endTime: task.endTime ?? failure.endTime, exitCode: task.exitCode ?? null }) };
    }
  }
  return [...records, ...unmatched.values()];
}

export function launchIncidentLines(evidence, exitCode) {
  const warning = persistenceWarning(JSON.stringify(evidence?.launchFailure));
  if (!warning) return [];
  const lines = ['- Docker created and started the container before the execution record could be saved.', '- Launch error `' + JSON.stringify(warning) + '`'];
  if (evidence.taskNeverStarted) lines.push('- Hive Mind did not release the start gate. The task never started.');
  else lines.push('- Hive Mind did not release the start gate. Check the task log for command activity.');
  if (exitCode != null && exitCode >= 0) lines.push('- Container exit code ' + exitCode);
  return lines;
}
