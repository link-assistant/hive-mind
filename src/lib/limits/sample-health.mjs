// Only the bot process owns these counters. Never persist paths, credentials,
// provider text, content fingerprints or user/account identifiers.
const reports = new Map();
const historyLimit = 16;
const providers = ['claude', 'codex'];
const sources = ['local', 'shared', 'router', 'unavailable'];
const storageFailures = ['transient', 'missing', 'incomplete', 'unsafe'];
const providerFailures = ['auth', 'temporary', 'rate_limited'];
const failures = [...storageFailures, ...providerFailures, 'storage'];
const routerSamples = new WeakMap();
const authorities = new WeakMap();

export function selectAuthority(cache, provider, path, version) {
  if (!authorities.has(cache)) authorities.set(cache, new Map());
  const selected = authorities.get(cache);
  const old = selected.get(provider);
  if (version !== null && old?.path === path && old.version === version) return old;
  if (old) {
    cache.delete(old.path);
    cache.delete(old.path + '-failure');
  }
  const generation = (old?.generation || 0) + 1;
  const current = { path, version, generation, valid: () => selected.get(provider) === current };
  selected.set(provider, current);
  return current;
}

export function recordSample(provider, result, { source = 'local', generation = null, checkedAt = Date.now(), until = null } = {}) {
  if (!providers.includes(provider)) return result;
  const samples = reports.get(provider) || [];
  const prior = samples.at(-1);
  const routed = source === 'router' && result;
  if (routed && routerSamples.has(result)) {
    const cached = routerSamples.get(result);
    if (cached === prior) return result;
    checkedAt = cached.checkedAt;
  }
  const usage = result?.usage;
  const window = meter => (Number.isFinite(meter?.percentage) ? meter.percentage : null);
  const failure = result?.storage || result?.failureKind === 'storage' ? (storageFailures.includes(result.cause) ? result.cause : 'storage') : providerFailures.includes(result?.failureKind) ? result.failureKind : 'unknown';
  samples.push({
    source,
    generation,
    checkedAt,
    until,
    lastSuccessfulAt: result?.success ? checkedAt : (prior?.lastSuccessfulAt ?? null),
    failure: result?.success ? null : failure,
    httpStatus: Number.isInteger(result?.httpStatus) ? result.httpStatus : null,
    sessionPercent: window(usage?.currentSession),
    weeklyPercent: window(usage?.allModels),
  });
  if (routed) routerSamples.set(result, samples.at(-1));
  reports.set(provider, samples.slice(-historyLimit));
  return result;
}

export function dateSample(row, now) {
  return { ...row, ageMs: Math.max(0, now - row.checkedAt), expired: Number.isFinite(row.until) && now >= row.until };
}

export function sampleHealth(now = Date.now()) {
  return Object.fromEntries(Array.from(reports, ([provider, samples]) => [provider, dateSample(samples.at(-1), now)]));
}

// Prior process observations are diagnostic only. Never restore them as
// live samples or cache entries, even when their original TTL has not elapsed.
export function previousSamples(health) {
  if (!health) return {};
  try {
    const { providerHistory, providers: latest } = JSON.parse(health);
    const history = {};
    for (const provider of providers) {
      const rows = providerHistory?.[provider] ?? [latest?.[provider]];
      if (!Array.isArray(rows)) continue;
      const saved = [];
      for (const row of rows.slice(-historyLimit)) {
        if (!Number.isFinite(row?.checkedAt)) continue;
        const sample = { source: sources.includes(row.source) ? row.source : 'unknown', failure: row.failure === null ? null : failures.includes(row.failure) ? row.failure : 'unknown' };
        for (const key of ['checkedAt', 'until', 'generation', 'lastSuccessfulAt', 'httpStatus', 'sessionPercent', 'weeklyPercent']) sample[key] = Number.isFinite(row[key]) ? row[key] : null;
        saved.push(sample);
      }
      if (saved.length) history[provider] = saved;
    }
    return history;
  } catch {
    return {};
  }
}

export function sampleHistory(previous) {
  const history = { ...previous };
  for (const [provider, samples] of reports) history[provider] = [...(previous[provider] || []), ...samples].slice(-historyLimit);
  return history;
}
