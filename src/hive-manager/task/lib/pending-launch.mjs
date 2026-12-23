// Also installed beside start-command's status formatter. Keep this module
// independent of Hive Mind so direct $ queries use the same guarded repair.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

function pending(record, hasActiveLaunch) {
  const options = record?.options;
  return options?.launchPending === true && options.isolated === 'docker' && options.isolationMode === 'detached' && typeof options.sessionName === 'string' && /^[a-z\d][a-z\d_.-]*$/i.test(options.sessionName) && ['executing', 'executed'].includes(record.status) && !hasActiveLaunch(record);
}

function stoppedContainer(record) {
  const { sessionName, containerId } = record.options;
  const format = '{{.Id}} {{.Name}} {{index .Config.Labels "start-command.uuid"}} {{index .Config.Labels "start-command.session"}} {{json .State}}';
  const output = execFileSync(process.env.START_DOCKER_BIN || 'docker', ['inspect', '--type', 'container', '--format', format, sessionName], { encoding: 'utf8', stdio: 'pipe', timeout: 5000, maxBuffer: 65536 });
  const [id, name, uuid, session, ...json] = output.trim().split(' ');
  if (!/^[a-f\d]{64}$/.test(id) || (containerId && containerId !== id) || name !== '/' + sessionName || uuid !== record.uuid || session !== sessionName) return;
  const state = JSON.parse(json.join(' '));
  const started = Date.parse(state.StartedAt);
  const finished = Date.parse(state.FinishedAt);
  if (state.Running !== false || state.Status !== 'exited' || !Number.isSafeInteger(state.ExitCode) || state.ExitCode < 0 || state.ExitCode > 255) return;
  if (!(started >= Date.parse(record.attempt?.startedAt ?? record.options.resumedAt ?? record.startTime) && finished >= started)) return;
  return { id, exitCode: state.ExitCode, startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString() };
}

export function reconcilePendingLaunch(store, record, { LockManager, hasActiveLaunch }) {
  try {
    if (!pending(record, hasActiveLaunch)) return record;
    // Inspect outside the database lock. Never block a status query for a
    // full launcher lock timeout, or replace a competing resume or stop.
    const container = stoppedContainer(record);
    if (!container) return record;
    const lock = new LockManager(store.lockFilePath);
    if (!lock.acquire(500)) throw new Error('Busy execution store');
    try {
      const records = store.readLinoRecords();
      const current = records.find(item => item.uuid === record.uuid);
      if (!isDeepStrictEqual(current, record) || !pending(current, hasActiveLaunch)) return record;
      if (current.status === 'executed' && current.exitCode >= 0 && current.exitCode != null && current.exitCode !== container.exitCode) return record;
      current.status = 'executed';
      current.exitCode = container.exitCode;
      current.containerStartedAt = container.startedAt;
      current.endTime = container.finishedAt;
      current.endTimeSource = 'docker-finished-at';
      current.options = { ...current.options, containerId: container.id, launchPending: false };
      store.writeLinoRecords(records);
      if (store.useLinks) store.writeLinksRecord(current);
      return current;
    } finally {
      lock.release();
    }
  } catch {
    // Failed probes or lock contention leave the reservation for a later query.
    if (process.env.START_DEBUG === '1') console.error('[DEBUG] Could not reconcile pending Docker launch');
    return record;
  }
}
