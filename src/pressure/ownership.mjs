import { inspect } from './docker.mjs';

export const sameOwner = (record, task) => record.host === task.host && record.execution === task.execution && record.containerId === task.containerId;

// The journal is diagnostic only. Preserve one authoritative intent per
// managed generation, including unconfirmed sends across process restarts.
export async function ownership(read, save) {
  let journal = (await read('actions')) || [];
  let owners = await read('owners');
  if (!owners) {
    owners = journal.filter((item, index) => journal.findLastIndex(row => sameOwner(row, item)) === index);
  }
  return {
    get records() {
      return owners;
    },
    async record(item, sessions) {
      const next = owners.filter(row => !sameOwner(row, item) && sessions.some(({ sessionInfo: i }) => i.executionUuid === row.execution && i.observedContainerId === row.containerId));
      next.push(item);
      await save('owners', next);
      owners = next;
      journal = [...journal.slice(-127), item];
      await save('actions', journal).catch(() => console.warn('[capacity] Action history unavailable. Current ownership saved.'));
    },
  };
}

// An ambiguous pause may belong to a human. Never grant a thaw lease on
// the basis of State.Paused alone. A running writer can safely be retried
// after checking its immutable generation again at the point of dispatch.
export async function reconcileIntent(task, prior, read) {
  if (!prior || prior.outcome === 'confirmed' || task.stopped) return;
  task.started = prior.started;
  try {
    const { state } = await inspect(task, read);
    if (state === 'running' && prior.action === 'pause' && !task.paused) return;
    if (state === 'running' && prior.action === 'unpause' && !task.paused) return;
    task.held = true;
    if (state === 'paused') {
      task.paused = true;
      return task.id + ' paused with uncertain ownership. Inspect before manual unpause.';
    }
  } catch {
    task.held = true;
  }
  return task.id + ' action unverified. Check Docker identity and state.';
}
