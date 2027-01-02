import { ownership, reconcileIntent, sameOwner } from './ownership.mjs';
import { taskFiles, diskActivity, localFilesystems } from './files.mjs';
import { recoveryOrder } from './recovery.mjs';
import { performance } from 'node:perf_hooks';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { inContainer, memoryProbe, probes, snapshotPath } from '../lib/resources/resource-probes.mjs';
import { snapshotMetric } from '../lib/resources/resource-scope.mjs';
import { readBoundedFile } from '../hive-manager/lib/files.mjs';
import { interval } from '../host-metrics/sample.mjs';
import { settings, requestMetrics } from '../host-metrics/network.mjs';
import { forecast, policy, trend } from './policy.mjs';
import { checkpointStore } from './checkpoint.mjs';
import { directory, readState, saveState, describe, withCapacity } from './state.mjs';
import { change, scopeMounts, workingSets } from './docker.mjs';

async function hostSource() {
  const remote = process.env.HIVE_MIND_METRICS_CLIENT && (await settings(process.env.HIVE_MIND_METRICS_CLIENT, 'client'));
  const snapshot = remote ? await requestMetrics(remote) : JSON.parse(await readBoundedFile(snapshotPath, 16384, 'host snapshot', { noFollow: true }));
  return { remote, snapshot };
}

export async function measure(sessions = [], readHost = hostSource) {
  const local = inContainer ? 'vm' : 'native';
  const paths = { root: '/', temporary: tmpdir(), home: homedir(), state: dirname(snapshotPath) };
  const bind = join(paths.home, '.codex');
  if (
    await lstat(bind).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })
  )
    paths.codex = bind;
  const { volumes, gaps } = await localFilesystems(sessions, paths);
  const rows = [];
  const add = (id, kind, data, at = Date.now()) => rows.push({ id, kind, at, writers: data.writers, roles: data.roles, free: data.availableBytes, total: data.totalBytes, files: data.files, freeFiles: data.freeFiles });
  for (const row of volumes) add(local + '-' + row.id, 'disk', row);
  const io = probes(local, false);
  for (const bound of inContainer ? [false, true] : [false]) {
    try {
      const memory = await memoryProbe(io, bound);
      if (!bound || memory.source === 'cgroup') add(bound ? 'cgroup-ram' : local + '-ram', 'memory', memory);
    } catch {
      gaps.push(bound ? 'cgroup.memory' : 'memory');
    }
  }
  let host = local;
  let busy = false;
  if (readHost !== hostSource || process.env.HIVE_MIND_METRICS_CLIENT || inContainer) {
    try {
      const { remote, snapshot } = await readHost();
      host = remote ? snapshot.host : 'host';
      // A missing counter cannot veto an independent emergency reading.
      for (const key of ['disk', 'memory']) {
        try {
          const data = snapshotMetric(snapshot, key);
          if (key === 'memory') add('host-ram', key, data, snapshot.timestamp);
          else if (!remote) add('host-disk', key, data, snapshot.timestamp);
          else {
            if (!snapshot.volumes.length) throw new Error('Missing host volumes');
            if (!(await scopeMounts(snapshot.volumes, sessions, remote.mounts))) gaps.push('mounts');
            for (const volume of snapshot.volumes) add('host-' + volume.id, key, volume, snapshot.timestamp);
          }
        } catch {
          gaps.push('host.' + key);
        }
      }
      if (remote) {
        for (const key of snapshot.gaps) {
          if (!['gpu', 'cpu', 'io', 'network', 'memoryPressure', 'memoryPressureLevel', 'ioPressure', 'swap'].includes(key) && !gaps.includes('host.' + key)) gaps.push('host.' + key);
        }
      }
      busy = snapshot.memoryPressureLevel > 1 || snapshot.memoryPressure > 10 || snapshot.ioPressure > 25 || snapshot.cpu?.psi > 50;
    } catch {
      gaps.push('physical host');
    }
  }
  const incomplete = gaps.some(name => !name.endsWith('.inodes'));
  return { rows, gaps, host, incomplete, busy };
}

export function historyWindow() {
  const series = new Map();
  const active = new Set();
  return {
    add(id, time, bytes, direction = 1, stamp) {
      active.add(id);
      const samples = series.get(id) || [];
      const last = samples.at(-1);
      if (last && stamp !== undefined) {
        // A cached layer has the same source timestamp even if clock
        // translation shifts by a fraction of a millisecond.
        if (stamp === last.stamp && bytes === last.bytes) return trend(samples);
        if (stamp <= last.stamp || bytes < last.bytes || time <= last.time || time - last.time > 360000) samples.length = 0;
      }
      if (!samples.length || samples.at(-1).time < time) samples.push({ time, bytes, stamp });
      while (samples.length > 120 || samples[0].time < time - 600000) samples.shift();
      series.set(id, samples);
      return trend(samples, 'bytes', direction);
    },
    // Keep a baseline and the last interval per counter, without writing
    // a full ten-minute series for every worker on every tick.
    counter(task, name, bytes, observed) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) return {};
      const { execution, containerId, prior, counters, at, time } = task;
      const id = JSON.stringify([execution, containerId, name]);
      if (!series.has(id) && prior && at >= prior.at && at - prior.at <= 15000) {
        const saved = prior.counters?.[name];
        if (Array.isArray(saved) && saved.length <= 3) {
          for (const pair of saved) {
            if (!Array.isArray(pair)) continue;
            const [stamp, value] = pair;
            if (Number.isSafeInteger(stamp) && stamp <= prior.at && stamp <= observed && at - stamp <= 600000 && Number.isSafeInteger(value) && value >= 0) this.add(id, time - (at - stamp), value, 1, stamp);
          }
        }
      }
      const result = this.add(id, time - (at - observed), bytes, 1, observed);
      const samples = series.get(id);
      counters[name] = [...new Set([samples[0], ...samples.slice(-2)])].map(sample => [sample.stamp, sample.bytes]);
      return samples.length > 1 ? result : {};
    },
    // Only transfer recent capacity samples. Monotonic clocks have different
    // origins across processes, so translate elapsed time at the handover.
    snapshot(rows, host, time) {
      return rows.slice(0, 32).map(({ id, total, kind }) => ({
        id,
        total,
        kind,
        samples: (series.get(host + ':' + id) || []).map(sample => [Math.round(time - sample.time), sample.bytes]),
      }));
    },
    restore(snapshot, rows, host, at, time) {
      const elapsed = at - snapshot?.at;
      if (snapshot?.host !== host || !(elapsed >= 0 && elapsed <= 15000) || !Array.isArray(snapshot.history)) return;
      for (const { id, kind, total } of rows) {
        const record = snapshot.history.find(item => item?.id === id && item.kind === kind && item.total === total);
        if (!Array.isArray(record?.samples) || record.samples.length > 120) continue;
        for (const pair of record.samples) {
          if (!Array.isArray(pair)) continue;
          const [age, bytes] = pair;
          if (Number.isSafeInteger(age) && age >= 0 && elapsed + age <= 600000 && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= total) this.add(host + ':' + id, time - elapsed - age, bytes, -1);
        }
      }
    },
    reset(id) {
      series.delete(id);
    },
    prune() {
      for (const key of series.keys()) if (!active.has(key)) series.delete(key);
      active.clear();
    },
  };
}

export function controller({ sessions, pause, unpause, signal, readDocker, preview = false, collect = measure, read = readState, save = saveState, stats = workingSets, clock = () => performance.now(), now = Date.now, config = policy() }) {
  let history = historyWindow();
  let ledger, demand, stableSince, previous, previousHost, lastAlert;
  return async function tick() {
    ledger ??= await ownership(read, save);
    const priorState = previous === undefined ? await read('current') : null;
    demand ??= priorState?.demand || [];
    const all = sessions();
    const scoped = all.filter(({ sessionInfo: i }) => i.isolationBackend === 'docker' && i.executionUuid && !i.retainedForResume && !i.stopDeliveredAt && (i.recoveryWait || (!i.terminalObservation && !i.completionNotifiedAt)));
    const { rows, gaps, host, incomplete, busy } = await collect(scoped);
    const tracked = scoped.filter(({ sessionInfo }) => !sessionInfo.recoveryWait);
    const usage = await stats(tracked.map(({ sessionInfo: i }) => i.observedContainerId).filter(id => /^[a-f0-9]{64}$/.test(id))).catch(() => new Map());
    const allocated = await taskFiles(tracked);
    const time = clock(),
      at = now();
    if (host !== previousHost || time - previous > 15000) {
      history = historyWindow();
      stableSince = undefined;
    }
    if (priorState) history.restore(priorState, rows, host, at, time);
    previousHost = host;
    previous = time;
    for (const row of rows) Object.assign(row, history.add(host + ':' + row.id, time - (at - row.at), row.free, -1));
    const countersByTask = new Map();
    const tasks = tracked.map(({ sessionName: id, sessionInfo: info }) => {
      const containerId = info.observedContainerId;
      const execution = info.executionUuid;
      const prior = ledger.records.find(item => sameOwner(item, { execution, containerId, host }));
      const automatic = info.paused && info.pausedBy === 'capacity' && prior?.action === 'pause' && prior.outcome === 'confirmed';
      const layerAt = Date.parse(info.containerFilesystemLastObservedAt);
      const last = priorState?.host === host ? priorState.demand?.find(item => item.execution === execution && item.containerId === containerId && item.host === host) : null;
      const task = { execution, containerId, prior: last, at, time, counters: {} };
      countersByTask.set(execution, task.counters);
      const disk = Number.isFinite(layerAt) && layerAt <= at && at - layerAt <= 360000 ? history.counter(task, 'disk', info.containerFilesystemLastBytes, layerAt) : {};
      const files = (allocated.get(containerId) || []).map(file => ({ ...file, ...history.counter(task, file.role + ':' + file.dev, file.bytes, at) }));
      const memory = history.counter(task, 'ram', usage.get(containerId), at);
      const growth = {},
        peak = {};
      const affected = rows.filter(row => !row.writers || row.writers.has(execution));
      for (const row of affected) {
        const resource = row.kind === 'memory' ? memory : diskActivity(row, disk, files, rows);
        growth[row.id] = automatic ? prior.growth?.[row.id] : resource.rate;
        peak[row.id] = automatic ? prior.peak?.[row.id] : resource.peak;
      }
      return { id, execution, containerId, host, name: info.dockerContainerName || info.containerName || info.sessionId || id, scopes: affected.map(row => row.id), growth, peak, automatic, started: automatic ? prior.started : undefined, paused: info.paused, stopped: info.stopRequestedByUser || info.stopPending, cooldown: prior?.outcome === 'unknown' && at - prior.at < 60000, since: prior?.at, at: automatic ? prior.at : at, footprint: info.containerFilesystemLastBytes };
    });
    history.prune();
    const operator = await read('operator');
    const discrepancies = [];
    for (const task of tasks) {
      task.held = operator?.executions?.includes(task.execution);
      const problem = await reconcileIntent(
        task,
        ledger.records.find(row => sameOwner(row, task)),
        readDocker
      );
      if (problem) discrepancies.push(problem);
    }
    if (preview && priorState?.stable && priorState.host === host && at >= priorState.at && at - priorState.at <= 15000) stableSince = time - 30000;
    const stable = time - stableSince >= 30000 && rows.every(row => row.confidence === 'sustained') && !gaps.includes('physical host') && !busy;
    const recovering = all.some(({ sessionInfo: i }) => i.recoveryWait && !i.stopRequestedByUser && !i.stopPending);
    const plan = forecast(rows, tasks, { recovering, now: at, config, stable, hold: operator?.hold, incomplete: incomplete || busy || discrepancies.length > 0 });
    plan.alerts.push(...discrepancies);
    if (incomplete || gaps.includes('physical host')) plan.alerts.push('Incomplete coverage (' + gaps.join(', ') + '). Check host-metrics probe.');
    if (busy) plan.alerts.push('Host pressure above admission limits.');
    if (!plan.ready) stableSince = undefined;
    else stableSince ??= time;
    for (const { execution, containerId, growth, peak, paused } of tasks) {
      if (!containerId || paused) continue;
      // Preserve recent estimates for recovery without crediting unobserved
      // writers with pressure relief or refreshing stale evidence.
      const last = demand.find(item => item.execution === execution && item.containerId === containerId && item.host === host);
      const measured = {};
      const retained = { growth: { ...growth }, peak: { ...peak } };
      for (const { id } of rows) {
        const stamp = last?.measured?.[id] ?? last?.at;
        if (growth[id] != null) measured[id] = at;
        else if (stamp <= at && at - stamp < 600000 && last.growth[id] != null) {
          measured[id] = stamp;
          retained.growth[id] = last.growth[id];
          retained.peak[id] = last.peak[id];
        }
      }
      demand = demand.filter(item => item.execution !== execution);
      demand.push({ execution, containerId, host, at, ...retained, measured, counters: countersByTask.get(execution) });
    }
    demand = demand.slice(-128);
    const recovery = recoveryOrder(
      all.filter(({ sessionInfo: i }) => !i.recoveryWait || !operator?.executions?.includes(i.executionUuid)),
      plan,
      config,
      at,
      demand.filter(item => item.host === host),
      ledger.records.filter(item => item.host === host)
    );
    if (!stable) delete recovery.next;
    if (recovery.next || recovery.waiting) {
      delete plan.supervised;
      delete plan.resume;
      delete plan.thaw;
    }
    if (recovery.waiting) {
      plan.alerts.push('Waiting for verified worker activity on ' + recovery.waiting);
    }
    const state = { at, config, host, stable, gaps, recovery, demand, history: history.snapshot(rows, host, time), ...plan };
    if (preview) return state;
    await save('current', state);
    const alert = JSON.stringify([plan.pause, plan.alerts, plan.ready, host]);
    if (alert !== lastAlert && (!plan.ready || plan.alerts.length)) console.warn('[capacity]', describe(state, false, at));
    lastAlert = alert;
    const urgent = new Set(plan.reports.filter(row => row.emergency).flatMap(row => row.selected));
    const actions = urgent.size ? [...urgent] : plan.pause.length ? plan.pause.slice(0, 1) : [plan.resume].filter(Boolean);
    for (const id of actions) {
      const task = tasks.find(t => t.id === id);
      if (!task.containerId || signal.aborted) continue;
      const freeze = plan.pause.length > 0;
      const reason = freeze
        ? plan.reports
            .filter(row => row.selected.includes(id))
            .map(row => row.id + ' ' + (row.emergency ? 'emergency' : 'forecast'))
            .join(', ')
        : 'Stable capacity';
      let pending = false;
      const persist = async outcome => {
        await ledger.record({ ...task, host, reason, action: freeze ? 'pause' : 'unpause', outcome, at: now() }, sessions());
        pending = outcome === 'pending';
      };
      const current = () => !signal.aborted && sessions().some(({ sessionName, sessionInfo: i }) => sessionName === id && i.executionUuid === task.execution && i.observedContainerId === task.containerId && !i.terminalObservation && !i.stopRequestedByUser && !i.stopPending && !i.stopDeliveredAt && (freeze ? !i.paused : i.paused && i.pausedBy === 'capacity'));
      const control = () => (freeze ? pause : unpause)(id, { requestedBy: 'capacity', reason, transition: () => change(task, freeze, { current, persist, read: readDocker }) });
      const result = await (freeze ? control() : withCapacity({ recovery: true, execution: task.execution, unpause: true }, control)).catch(() => null);
      stableSince = undefined;
      if (result?.success) {
        // A changed writer set invalidates the aggregate slope. Keep the
        // individual histories and wait for the next net measurement.
        for (const scope of task.scopes) history.reset(host + ':' + scope);
      } else {
        if (pending) await persist('unknown').catch(() => console.warn('[capacity] Cannot checkpoint outcome', id));
        console.warn('[capacity] Unverified action', id);
      }
    }
    return state;
  };
}

export async function monitor(options) {
  const checkpoint = checkpointStore(directory(), saveState);
  const tick = controller({ save: checkpoint.save, ...options });
  try {
    let failed = false;
    while (!options.signal.aborted) {
      const start = performance.now();
      try {
        await tick();
        failed = false;
      } catch (error) {
        if (!failed) console.warn('[capacity] Measurement or control unavailable', error.code || error.name);
        failed = true;
      }
      await delay(Math.max(500, interval - (performance.now() - start)), undefined, { signal: options.signal, ref: false }).catch(() => {});
    }
  } finally {
    await checkpoint.close();
  }
}
