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

export function forecast(rows, tasks, { now = Date.now(), config = policy(), hold = false, recovering = false, stable = false, incomplete = false, reserved = 0, ramReserved = 0 } = {}) {
  const reports = [];
  const pauses = new Set();
  const alerts = [];
  let ready = !hold && !incomplete && rows.length > 0;
  let canResume = ready && stable;
  const scopes = new Set();
  const candidates = tasks.filter(task => task.automatic && task.paused && !task.held && !task.stopped);
  // Ordinary starts and history allocations compete for the same pool
  // until the recovery batch has cleared.
  const staged = recovering || candidates.length > 0;
  const rank = new Map(candidates.map(task => [task.id, 0]));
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
    const affected = tasks.filter(task => task.scopes.includes(id));
    const growth = task => Math.max(0, task.growth?.[id] || 0);
    const active = affected.filter(task => !task.paused && !task.stopped && !task.held);
    const selected = [];
    let remaining = rate;
    if (emergency) selected.push(...active);
    else if (predicted && config.mode === 'predictive') {
      const sorted = active.filter(task => growth(task) > 0).sort((a, b) => growth(b) - growth(a) || a.id.localeCompare(b.id));
      for (const task of sorted) {
        if (remaining === 0 || free - remaining * config.horizon - peak > threshold) break;
        selected.push(task);
        remaining = Math.max(0, remaining - growth(task));
      }
    }
    for (const task of selected) pauses.add(task.id);
    const projected = free - startup - Math.max(peak, rate * config.horizon);
    if (emergency || predicted || projected <= (staged ? exit : warning)) ready = false;
    if (emergency || predicted || projected <= exit) canResume = false;
    if (emergency || (predicted && (memory || !selected.length || free - remaining * config.horizon <= threshold))) alerts.push(id + (memory ? ' RAM reserve threatened. Frozen processes retain RAM.' : ' Verify external writes and capacity.'));
    for (const task of candidates.filter(task => task.scopes.includes(id))) {
      const cost = (growth(task) * config.horizon + (task.peak?.[id] || 0)) / Math.max(1, projected - exit);
      rank.set(task.id, Math.max(rank.get(task.id), cost));
    }
    reports.push({ id, roles: row.roles, ...(row.writers && { writerCount: row.writers.size }), kind, free, at, rate, short: row.short, long: row.long, peak, minutes, threshold, freeFiles, confidence: row.confidence, emergency, predicted, remaining, selected: selected.map(task => task.id) });
  }
  const resume = canResume && ready && !pauses.size ? candidates.filter(task => task.scopes.length && task.scopes.every(key => scopes.has(key)) && rank.get(task.id) < 1).sort((a, b) => rank.get(a.id) - rank.get(b.id) || a.since - b.since || a.id.localeCompare(b.id))[0]?.id : undefined;
  return { ready, staged, hold, reports, alerts, pause: [...pauses], resume };
}
