// Only the bot process owns these counters. Never persist paths, credentials,
// provider text, content fingerprints or user/account identifiers.
const reports = new Map();
const routerTimes = new WeakMap();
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
  if (!['claude', 'codex'].includes(provider)) return result;
  if (source === 'router' && result) {
    if (!routerTimes.has(result)) routerTimes.set(result, checkedAt);
    checkedAt = routerTimes.get(result);
  }
  const prior = reports.get(provider);
  const usage = result?.usage;
  const window = meter => (Number.isFinite(meter?.percentage) ? meter.percentage : null);
  const failure = result?.storage || result?.failureKind === 'storage' ? (['transient', 'missing', 'incomplete', 'unsafe'].includes(result.cause) ? result.cause : 'storage') : ['auth', 'temporary', 'rate_limited'].includes(result?.failureKind) ? result.failureKind : 'unknown';
  reports.set(provider, {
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
  return result;
}

export function sampleHealth(now = Date.now()) {
  return Object.fromEntries(Array.from(reports, ([provider, row]) => [provider, { ...row, ageMs: Math.max(0, now - row.checkedAt), expired: row.until !== null && now >= row.until }]));
}
