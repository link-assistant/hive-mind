// Also installed beside start-command's status formatter. Keep this module
// independent of Hive Mind so direct $ queries use the same guarded repair.
import { closeSync, constants, fstatSync, openSync, readSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deferMirror } from './store-observations.mjs';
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

// A stopped launch may outlive two lock timeouts and the container itself.
// Bind its durable receipt to this reservation, never a later resume.
function receipt(store, record) {
  const identity = [record.uuid, record.startTime, record.attempt?.number, record.options.sessionName, record.options.launchOwner?.hostname, record.options.launchOwner?.pid];
  return store.lockFilePath + '.stopped-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export function recordStoppedLaunch(store, record, atomicWrite) {
  try {
    atomicWrite(receipt(store, record), record.endTime);
  } catch {
    console.error('Could not persist the stopped Docker launch receipt for ' + record.uuid);
  }
}

function stoppedReceipt(file, record) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    // The launcher writes exactly new Date().toISOString(). Never follow a
    // link or read a stream, even if the receipt directory was replaced.
    if (!before.isFile() || before.size !== 24 || before.nlink !== 1) return;
    const bytes = Buffer.alloc(25);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== 24) return;
    const after = fstatSync(fd);
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) return;
    const finishedAt = bytes.toString('utf8', 0, 24);
    const finished = Date.parse(finishedAt);
    const reserved = Date.parse(record.attempt?.startedAt ?? record.options.resumedAt ?? record.startTime);
    if (finished >= reserved && new Date(finished).toISOString() === finishedAt) return { finishedAt, exitCode: -1 };
  } catch (error) {
    if (error.code !== 'ENOENT' && process.env.START_DEBUG === '1') console.error('[DEBUG] Unreadable Docker launch receipt');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function absent(error, session) {
  if (error.status !== 1 || error.signal || error.code || error.stdout?.trim()) return false;
  const match = /^Error(?: response from daemon)?: No such (?:container|object)(?:: (.+))?$/.exec(error.stderr?.trim());
  return match && (!match[1] || match[1] === session);
}

export function reconcilePendingLaunch(store, record, { LockManager, hasActiveLaunch }) {
  try {
    if (!pending(record, hasActiveLaunch)) return record;
    // Inspect outside the database lock. Never block a status query for a
    // full launcher lock timeout, or replace a competing resume or stop.
    const file = receipt(store, record);
    const stopped = stoppedReceipt(file, record);
    let container;
    try {
      container = stoppedContainer(record);
    } catch (error) {
      if (!stopped || !absent(error, record.options.sessionName)) throw error;
      container = stopped;
    }
    if (!container) return record;
    const lock = new LockManager(store.lockFilePath);
    if (!lock.acquire(500)) throw new Error('Busy execution store');
    try {
      const records = store.readLinoRecords();
      const matches = records.filter(item => item.uuid === record.uuid);
      if (matches.length !== 1) return record;
      const [current] = matches;
      if (!isDeepStrictEqual(current, record) || !pending(current, hasActiveLaunch)) return record;
      if (current.status === 'executed' && current.exitCode >= 0 && current.exitCode != null && current.exitCode !== container.exitCode) return record;
      current.status = 'executed';
      current.exitCode = container.exitCode;
      if (container.startedAt) current.containerStartedAt = container.startedAt;
      current.endTime = container.finishedAt;
      current.endTimeSource = container.id ? 'docker-finished-at' : 'observed-at';
      current.options = { ...current.options, ...(container.id && { containerId: container.id }), launchPending: false };
      store.writeLinoRecords(records);
      if (stopped) {
        try {
          rmSync(file, { force: true });
        } catch {
          if (process.env.START_DEBUG === '1') console.error('[DEBUG] Could not remove consumed launch receipt');
        }
      }
      deferMirror(store, [current.uuid]);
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
