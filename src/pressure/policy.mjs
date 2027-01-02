import { recoveryCost, compareDemand } from './recovery.mjs';
export const GB = 1_000_000_000;
const known = n => Number.isSafeInteger(n) && n >= 0;

export function policy(env = process.env) {
  const get = (name, value) => Number(env['HIVE_MIND_PRESSURE_' + name] ?? value);
  const config = { emergency: get('EMERGENCY_GB', 5) * GB, warn: get('WARN_GB', 10) * GB, resume: get('RESUME_GB', 20) * GB, horizon: get('MINUTES', 10), memory: get('RAM_GB', 1) * GB, startup: get('START_GB', 3) * GB, ramStartup: get('START_RAM_GB', 0.5) * GB, mode: env.HIVE_MIND_PRESSURE_MODE || 'predictive' };
  if (![config.emergency, config.warn, config.resume, config.memory, config.startup, config.ramStartup].every(known) || !(config.warn > config.emergency && config.emergency > 0 && config.resume > config.warn && config.horizon >= 1 && config.horizon <= 60 && config.memory > 0) || !['predictive', 'emergency'].includes(config.mode)) throw new Error('Invalid pressure policy');
  return config;
}

// A net loss already includes the task deltas. Never add them to it.
// Discontinuities start a fresh window. One burst affects headroom immediately.
export function trend(samples, key = 'bytes', direction = 1) {
  const last = samples.at(-1);
  const valid = [];
  let peak = 0;
  for (const row of samples) {
    const previous = valid.at(-1);
    if (previous && (row.time <= previous.time || row.time - previous.time > 360000 || (direction > 0 && row[key] < previous[key]))) {
      valid.length = 0;
      peak = 0;
    }
    if (!known(row[key])) {
      valid.length = 0;
      peak = 0;
      continue;
    }
    if (valid.length) peak = Math.max(peak, direction * (row[key] - previous[key]));
    valid.push(row);
  }
  const rate = start => (start && last.time > start.time ? Math.max(0, (direction * (last[key] - start[key]) * 60000) / (last.time - start.time)) : 0);
  const short = rate(valid.find(row => row.time >= last.time - 30000) ?? valid[0]);
  const long = rate(valid[0]);
  return { rate: Math.max(long, short), short, long, peak, confidence: valid.length >= 4 && last.time - valid[0].time >= 15000 ? 'sustained' : 'low' };
}

// First cover emergencies. A shared writer can protect more than one
// remaining resource. The largest single-resource minimum is a lower
// bound, and the union of fastest-first selections is a safe upper bound.
function choosePauses(reports, tasks, config, alerts) {
  const active = tasks.filter(task => !task.paused && !task.stopped && !task.held && !task.cooldown);
  const mandatory = new Set();
  for (const report of reports.filter(row => row.emergency)) {
    report.selected = tasks.filter(task => !task.paused && !task.stopped && task.scopes.includes(report.id)).map(task => task.id);
    for (const id of report.selected) mandatory.add(id);
  }
  const limits = [];
  const scores = new Map();
  const union = new Set();
  let minimum = 0;
  for (const row of reports) {
    if (!row.predicted || row.emergency || config.mode !== 'predictive') continue;
    const growth = new Map();
    let rate = row.rate;
    for (const task of active) {
      const value = task.growth?.[row.id];
      if (!(value > 0) || !task.scopes.includes(row.id)) continue;
      if (mandatory.has(task.id)) {
        row.selected.push(task.id);
        rate = Math.max(0, rate - value);
      } else growth.set(task.id, value);
    }
    row.remaining = rate;
    const safe = remaining => remaining <= 0 || row.free - remaining * config.horizon - row.peak > row.threshold;
    if (safe(rate) || !growth.size) continue;
    let count = 0;
    for (const [id, value] of [...growth].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))) {
      scores.set(id, (scores.get(id) || 0) + value / rate);
      if (!safe(row.remaining)) {
        union.add(id);
        row.remaining = Math.max(0, row.remaining - value);
        count++;
      }
    }
    minimum = Math.max(minimum, count);
    // If even all known writers fall short, require all of them and
    // escalate the remaining external pressure independently.
    const sufficient = safe(row.remaining) ? safe : remaining => remaining <= row.remaining;
    limits.push({ row, growth, safe: sufficient, rate });
  }
  let chosen = [...union];
  // A finite search keeps the control loop responsive even when many
  // heterogeneous resources and tasks compete during a single tick.
  if (minimum < union.size && scores.size < limits.reduce((sum, limit) => sum + limit.growth.size, 0)) {
    const ranked = [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a) || a.localeCompare(b));
    let budget = 4096;
    outer: for (let size = minimum; size < union.size; size++) {
      const indices = Array.from({ length: size }, (_, i) => i);
      for (;;) {
        if (--budget < 0) {
          alerts.push('Pause search limit reached. Recheck after the next sample.');
          break outer;
        }
        const trial = indices.map(index => ranked[index]);
        if (limits.every(({ growth, safe, rate }) => safe(trial.reduce((left, id) => left - (growth.get(id) || 0), rate)))) {
          chosen = trial;
          break outer;
        }
        let index = size - 1;
        while (index >= 0 && indices[index] === ranked.length - size + index) index--;
        if (index < 0) break;
        indices[index]++;
        for (let i = index + 1; i < size; i++) indices[i] = indices[i - 1] + 1;
      }
    }
  }
  for (const { row, growth, rate } of limits) {
    row.remaining = rate;
    for (const id of chosen) {
      if (!growth.has(id)) continue;
      row.selected.push(id);
      row.remaining = Math.max(0, row.remaining - growth.get(id));
    }
  }
  return [...mandatory, ...chosen];
}

export function forecast(rows, tasks, { now = Date.now(), config = policy(), hold = false, recovering = false, stable = false, incomplete = false, reserved = 0, ramReserved = 0 } = {}) {
  const reports = [];
  const alerts = [];
  let ready = !hold && !incomplete && rows.length > 0;
  let canResume = ready && stable;
  const scopes = new Set();
  const candidates = tasks.filter(task => task.automatic && task.paused && !task.held && !task.stopped);
  // Ordinary starts and history allocations compete for the same pool
  // until the recovery batch has cleared.
  const staged = recovering || candidates.length > 0;
  for (const row of rows) {
    const { id, free, total, at, rate, peak = 0, freeFiles, files, kind = 'disk' } = row;
    if (scopes.has(id) || !id || !known(total) || total === 0 || !known(free) || free > total || !known(at) || at > now || now - at > 15000 || !Number.isFinite(rate) || rate < 0 || !known(peak) || (files != null && (!known(files) || !known(freeFiles) || freeFiles > files))) {
      alerts.push('Unverified capacity');
      ready = canResume = false;
      continue;
    }
    scopes.add(id);
    const memory = kind === 'memory';
    const floor = memory ? config.memory : config.emergency;
    const warning = memory ? config.memory * 1.5 : config.warn;
    const exit = memory ? config.memory * 2 : config.resume;
    const startup = memory ? config.ramStartup + ramReserved : config.startup + reserved;
    const threshold = free <= warning ? floor : warning;
    const minutes = rate > 0 ? Math.max(0, free - threshold) / rate : null;
    const emergency = !memory && (free < floor || (rate > 0 && free - rate / 4 <= floor) || (peak > 0 && free - peak <= floor) || (files > 0 && freeFiles <= Math.max(1, files * 0.001)));
    const predicted = free < warning || (rate > 0 && free - rate * config.horizon <= warning) || free - peak < warning || (files > 0 && freeFiles < files * 0.01);
    const projected = free - startup - Math.max(peak, rate * config.horizon);
    if (emergency || predicted || projected <= (staged ? exit : warning)) ready = false;
    if (emergency || predicted || projected <= exit) canResume = false;
    reports.push({ id, roles: row.roles, ...(row.writers && { writerCount: row.writers.size, writers: [...row.writers] }), kind, free, at, rate, short: row.short, long: row.long, peak, minutes, threshold, freeFiles, confidence: row.confidence, emergency, predicted, remaining: rate, selected: [] });
  }
  const pause = choosePauses(reports, tasks, config, alerts);
  for (const { id, kind, emergency, predicted, selected, free, remaining, threshold, peak } of reports) {
    const memory = kind === 'memory';
    if (emergency || (predicted && (memory || !selected.length || free - remaining * config.horizon - peak <= threshold))) alerts.push(id + (memory ? ' RAM reserve threatened. Frozen processes retain RAM.' : ' Verify external writes and capacity.'));
  }
  // A freeze changes the writer set, not the bytes already allocated.
  // Never resume these attempts automatically below the normal floor.
  let supervised;
  if (!ready && !hold && !incomplete && tasks.length && tasks.every(task => task.paused)) {
    const measured = reports.length && reports.length === rows.length && reports.some(row => row.kind === 'disk') && reports.some(row => row.kind === 'memory') && reports.every(row => !row.predicted && !row.emergency && row.free - Math.max(row.peak, row.rate * config.horizon) > (row.kind === 'memory' ? 2 * config.memory + config.ramStartup : config.warn + config.startup));
    if (measured) {
      const eligible = tasks.filter(task => task.execution && !task.held && !task.stopped && !task.cooldown && task.scopes.length && task.scopes.every(id => scopes.has(id)));
      supervised = eligible
        .map(task => ({ execution: task.execution, footprint: task.footprint || 0, ...recoveryCost(reports, { ...config, resume: config.warn }, task, now) }))
        .filter(task => task.ratio < 1)
        .sort(compareDemand)[0]?.execution;
    }
    alerts.push(supervised ? 'Automatic recovery waiting for reserves. Verify the host before hive-manager tasks unpause ' + supervised + ' --supervised' : 'No paused task fits verified reserves. Inspect hive-manager pressure status and restore capacity without deleting work.');
  }
  const thaw =
    canResume && ready && !pause.length
      ? candidates
          .filter(task => task.scopes.length && task.scopes.every(key => scopes.has(key)))
          .map(task => ({ id: task.id, execution: task.execution || task.id, footprint: task.footprint || 0, ...recoveryCost(reports, config, task, now) }))
          .filter(task => task.ratio < 1)
          .sort(compareDemand)[0]
      : undefined;
  return { ready, staged, hold, reports, alerts, pause, supervised, resume: thaw?.id, thaw };
}
