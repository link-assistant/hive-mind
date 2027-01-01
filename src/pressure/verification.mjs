import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { withStateLock } from '../lib/runtime/state-lock.mjs';
import { createSessionStore } from '../lib/sessions/store.mjs';
import { pendingLaunchStop } from '../lib/sessions/stop-request.mjs';
import { savedTarget } from '../recovery/manager-resume.mjs';
import { inspect } from './docker.mjs';
import { ownership, sameOwner } from './ownership.mjs';
import { controller } from './monitor.mjs';
import { readState, saveState, requireCapacity, withCapacity } from './state.mjs';

export function setHold(hold, execution) {
  if (execution !== undefined && !taskUuidPattern.test(execution)) throw new Error('Specify an execution UUID for a task hold.');
  return withStateLock(
    'pressure-operator',
    async () => {
      const operator = (await readState('operator')) ?? {};
      if (execution) {
        const targets = new Set(operator.executions);
        if (hold) targets.add(execution);
        else targets.delete(execution);
        operator.executions = [...targets];
      } else operator.hold = hold;
      await saveState('operator', { ...operator, at: Date.now() });
    },
    { mode: 'pid' }
  );
}

function identity({ sessionName, sessionInfo: info }, host) {
  return { host, execution: info.executionUuid, containerId: info.observedContainerId, name: info.dockerContainerName || info.containerName || info.sessionId || sessionName };
}
const stale = (at, now) => !(at <= now && now - at <= 15000);

// Reuse the controller without publishing a decision, recording an action,
// acquiring an allocation or modifying the bot's sessions.
export async function livePlan({ sessions, read = readState, readDocker, now = Date.now, ...options } = {}) {
  sessions ??= await createSessionStore().load({ strict: true });
  const previous = await read('current');
  const owners = (await ownership(read)).records;
  const state = await controller({ ...options, sessions: () => sessions, preview: true, read, readDocker, now })();
  const discrepancies = [];
  const at = now();
  if (!previous?.reports?.length || stale(previous.at, at) || previous.reports.some(row => stale(row.at, at))) discrepancies.push('Stale or missing monitor sample. Check the bot and host-metrics service.');
  if (previous && previous.host !== state.host) discrepancies.push('Host identity changed. Verify the metrics client.');
  for (const gap of state.gaps) discrepancies.push('Unavailable probe: ' + gap);
  const checked = new Set();
  for (const entry of sessions) {
    const i = entry.sessionInfo;
    if (i.isolationBackend !== 'docker' || i.retainedForResume || i.stopDeliveredAt || (!i.recoveryWait && (i.terminalObservation || i.completionNotifiedAt))) continue;
    const task = identity(entry, state.host);
    const owner = owners.find(row => sameOwner(row, task));
    if (owner) checked.add(owner);
    const issue = message => discrepancies.push(task.execution + ' ' + message);
    if (owner && owner.outcome !== 'confirmed') issue('action unconfirmed. Inspect Docker before retrying.');
    if (i.pausedBy === 'capacity' && (owner?.action !== 'pause' || !owner.started)) issue('missing pause receipt.');
    try {
      const observed = await inspect({ ...task, started: owner?.started }, readDocker);
      const expected = i.recoveryWait ? 'exited' : i.paused ? 'paused' : 'running';
      if (observed.state !== expected) issue('expected ' + expected + ', observed ' + observed.state + '. Check tasks status.');
      // The manager changes Docker directly. Only the bot observes that
      // transition into the session, without rewriting the policy journal.
      const resumedAt = Date.parse(i.capacityUnpausedAt);
      const reconciled = observed.state === 'running' && owner?.started && owner.at < resumedAt && resumedAt <= at;
      if (owner && (owner.name !== task.name || (owner.action === 'pause' && !i.paused && !reconciled) || (owner.action === 'unpause' && i.pausedBy === 'capacity'))) issue('receipt does not match the session.');
    } catch {
      issue('Docker identity or generation unavailable. Check tasks status.');
    }
  }
  for (const row of owners) if (!checked.has(row) && row.action === 'pause' && sessions.some(({ sessionInfo: i }) => i.executionUuid === row.execution && !i.retainedForResume && !i.stopDeliveredAt)) discrepancies.push(row.execution + ' unmatched pause receipt. Verify the host and container.');
  if (!state.reports.length) discrepancies.push('No live measurements. Check the monitor and host-metrics service.');
  if (state.reports.some(row => stale(row.at, now()))) discrepancies.push('Measurement expired during verification. Retry.');
  return { state, discrepancies, verified: discrepancies.length === 0 };
}

export async function guardedUnpause(execution, dispatch, { supervised = false, readDocker } = {}) {
  const saved = await savedTarget(execution);
  const managed = await readState('current');
  if (!saved && !managed) return withCapacity({ recovery: true, execution }, dispatch);
  if (!saved || !saved.sessionInfo.paused) throw new Error('No matching paused session. Check tasks status.');
  const automatic = saved.sessionInfo.pausedBy === 'capacity';
  let sent = false;
  const options = { recovery: true, execution, supervised, unpause: automatic || 'manual', allocated: () => sent };
  return withCapacity(options, async () => {
    const task = identity(saved, managed?.host);
    const owners = (await ownership(readState)).records;
    const owner = owners.find(row => sameOwner(row, task));
    if (automatic && (owner?.action !== 'pause' || owner.outcome !== 'confirmed' || !owner.started)) throw new Error('Missing confirmed pause ownership.');
    if (automatic) task.started = owner.started;
    const before = await inspect(task, readDocker);
    if (before.state !== 'paused') throw new Error('Docker task is no longer paused.');
    const latest = await savedTarget(execution);
    const info = latest?.sessionInfo;
    if (!info?.paused || info.pausedBy !== saved.sessionInfo.pausedBy || info.stopRequestedByUser || info.stopPending || info.stopDeliveredAt || !sameOwner(task, identity(latest, managed?.host)) || task.execution !== execution) throw new Error('Pause ownership changed or stop requested.');
    for (const key of new Set([execution, latest.sessionName, info.sessionId, task.name].filter(Boolean))) if (await pendingLaunchStop(key)) throw new Error('Pending stop.');
    await requireCapacity(options);
    sent = true;
    const result = await dispatch();
    const after = await inspect({ ...task, started: before.started }, readDocker);
    if (after.state !== 'running') throw new Error('Unpause unconfirmed. Inspect Docker before retrying.');
    return result;
  });
}
