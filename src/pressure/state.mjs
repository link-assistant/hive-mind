import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { resolveBotStateDir } from '../lib/sessions/store.mjs';
import { withStateLock } from '../lib/runtime/state-lock.mjs';
import { readBoundedFile } from '../hive-manager/lib/files.mjs';
import { writeEvidence } from '../recovery/evidence-file.mjs';
import { GB } from './policy.mjs';

const reservation = new AsyncLocalStorage();
export const directory = () => join(resolveBotStateDir(), 'pressure');

export async function readState(name) {
  const path = join(directory(), name + '.json');
  const { lstat } = await import('node:fs/promises');
  const exists = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!exists) return null;
  return JSON.parse(await readBoundedFile(path, 512 * 1024, 'pressure state', { noFollow: true }));
}

export const saveState = (name, value) => writeEvidence(directory(), name + '.json', value);

let monitoringSince;
export async function beginMonitoring() {
  monitoringSince = Date.now();
  // Failing to persist must never disable the local barrier or stop the
  // administrator from receiving updates on an already full filesystem.
  await saveState('managed', { at: monitoringSince }).catch(error => console.warn('[capacity] Startup marker unavailable', error.code || error.name));
}

export function freshMeasurements(state, now = Date.now()) {
  const fresh = at => Number.isFinite(at) && now >= at && now - at <= 15000;
  return fresh(state?.at) && Array.isArray(state.reports) && state.reports.length > 0 && state.reports.every(row => fresh(row?.at));
}

export async function barrier({ recovery = false, extra = 0, execution, unpause = false, supervised = false } = {}) {
  const [state, operator, allocation, managed] = await Promise.all([readState('current'), readState('operator'), readState('allocation'), readState('managed')]);
  if (operator?.hold || (execution && operator?.executions?.includes(execution))) return 'Administrator hold. Check hive-manager pressure status.';
  if ((managed || monitoringSince) && !(state?.at >= Math.max(monitoringSince ?? 0, managed ? managed.at : 0))) return 'Waiting for fresh capacity measurements.';
  if (!state && !process.env.HIVE_MIND_METRICS_CLIENT && !process.env.HIVE_MIND_PRESSURE_REQUIRED) return null;
  if (!freshMeasurements(state)) return 'Waiting for fresh capacity measurements.';
  if (allocation && state.reports.some(row => row.at <= allocation.at)) return 'Waiting for a sample after the last allocation.';
  if (recovery && state.recovery?.waiting) return 'Waiting for verified worker activity before another recovery.';
  const selected = supervised && recovery && unpause && execution && execution === state.supervised && !state.hold && !state.pause.length;
  if (unpause && !selected && (state.recovery?.next || ((unpause === true || state.thaw) && execution !== state.thaw?.execution))) return 'Waiting for the selected unpause.';
  if (execution && !unpause && state.recovery?.candidates?.length && execution !== state.recovery.next) return 'Waiting for the selected recovery attempt.';
  const automatic = !supervised && (recovery || state.staged || Boolean(state.recovery?.waiting));
  if ((!state.ready && !selected) || (automatic && !state.stable)) return 'Waiting for stable disk and RAM headroom.';
  for (const report of state.reports) {
    const { config } = state;
    const projected = report.free - Math.max(report.peak, report.rate * config.horizon);
    if (report.kind === 'disk') {
      if (!(projected - Math.max(extra, config.startup) > (automatic ? config.resume : config.warn))) return 'Insufficient physical storage for this allocation.';
    } else if (report.kind !== 'memory' || !(projected - config.ramStartup > config.memory * (automatic ? 2 : 1.5))) return 'Insufficient verified RAM for this allocation.';
  }
  return null;
}

export async function requireCapacity(options) {
  const reason = await barrier(options);
  if (reason) throw Object.assign(new Error(reason), { code: 'EAGAIN', capacity: true });
}

// The outer launch owns its nested database preparation. Keep the sampler
// outside this lock so fresh evidence can arrive during a long allocation.
export async function withCapacity(options, operation) {
  if (options?.recovery && !options.unpause && !options.paced) {
    const { withDispatch, settlementHold } = await import('../lib/queue/dispatch.mjs');
    const hold = await settlementHold();
    if (hold) throw Object.assign(new Error(hold), { code: 'EAGAIN', capacity: true });
    if (await readState('managed')) return withDispatch({ sessionId: options.execution, backend: 'docker' }, () => withCapacity({ ...options, paced: true }, operation));
  }
  const check = async () => {
    await requireCapacity(options);
    return operation();
  };
  if (reservation.getStore()) return check();
  if (!process.env.HIVE_MIND_PRESSURE_REQUIRED && !process.env.HIVE_MIND_METRICS_CLIENT && !(await readState('current'))) return check();
  return withStateLock(
    'capacity',
    () =>
      reservation.run(true, async () => {
        await requireCapacity(options);
        try {
          return await operation();
        } finally {
          if (!options?.allocated || options.allocated()) await saveState('allocation', { at: Date.now() }).catch(() => console.warn('[capacity] Allocation time unavailable'));
        }
      }),
    { mode: 'pid', timeoutMs: 30000, heartbeatMs: 5000 }
  );
}

export function describe(state, detailed = false, now = Date.now(), operatorHold = false) {
  const held = operatorHold || state?.hold;
  if (!state) return held ? 'Administrator hold' : '';
  if (!freshMeasurements(state, now)) return [held && 'Administrator hold', 'Waiting for fresh capacity measurements.', ...(!state.reports?.length ? (state.alerts ?? []).slice(0, 4) : [])].filter(Boolean).join('\n');
  const rows = state.reports.filter(row => detailed || (!state.ready && row.kind === 'disk') || row.predicted || row.emergency);
  const text = rows.slice(0, 8).map(row => row.id + ' ' + (row.free / GB).toFixed(2) + ' GB free · ' + (row.rate / GB).toFixed(3) + ' GB/min · ' + (row.minutes == null ? 'flat' : row.minutes.toFixed(1) + ' min to ' + row.threshold / GB + ' GB') + ' · ' + Math.ceil((now - row.at) / 1000) + 's old · ' + row.confidence + (row.writerCount == null ? '' : ' · writable by ' + row.writerCount));
  if (held || !state.ready || detailed) text.push(held ? 'Administrator hold' : state.ready ? 'Capacity available' : 'Waiting for capacity. Check hive-manager pressure status.');
  if (!held && detailed && state.recovery?.candidates?.length) text.push('Interrupted ' + state.recovery.candidates.length + ' · next ' + (state.recovery.next || 'waiting'));
  if (state.pause.length)
    text.push(
      'Pause ' +
        state.pause
          .slice(0, 6)
          .map(id => id.slice(0, 8))
          .join(', ')
    );
  return [...text, ...state.alerts.slice(0, 4)].join('\n');
}
