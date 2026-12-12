/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { getCachedAntigravityLimits, resetLimitCache } from '../src/limits.lib.mjs';
import { QUEUE_CONFIG } from '../src/queue-config.lib.mjs';
import { announceUsageLimitWait, evaluateWatchTimeout } from '../src/solve.auto-merge-guards.lib.mjs';
import { calculateWaitTime } from '../src/solve.validation.lib.mjs';
import { createWatchProgress } from '../src/solve.watch-progress.lib.mjs';
import { checkApiLimits } from '../src/telegram-solve-queue.throttling.lib.mjs';
import { detectUsageLimit, extractResetTime, formatResetTimeWithRelative, isUsageLimitError, parseResetTime } from '../src/usage-limit.lib.mjs';

const observedAt = Date.parse('2026-12-10T22:20:36.009Z');
const fiveHourReset = '2026-12-11T07:46:03Z';
const weeklyReset = '2026-12-14T12:19:51Z';
const quotaMessage = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h5m57s.';

test('Antigravity countdown is anchored when the error is detected', t => {
  t.mock.timers.enable({ apis: ['Date'], now: observedAt });
  const limit = detectUsageLimit(quotaMessage);
  assert.deepEqual(limit, { isUsageLimit: true, resetTime: '2026-12-11T01:26:33.009Z', timezone: null });
  assert.equal(extractResetTime('3h5m57s'), limit.resetTime);
  assert.equal(parseResetTime('in 3h 5m 57s').toISOString(), limit.resetTime);
  assert.equal(calculateWaitTime(limit.resetTime), 11_157_000);

  t.mock.timers.tick(60_000);
  assert.equal(calculateWaitTime(limit.resetTime), 11_097_000);
  assert.equal(calculateWaitTime('in 3h 5m 57s', null, observedAt), 11_097_000);
  assert.equal(formatResetTimeWithRelative(limit.resetTime), 'in 3h 4m (Dec 11, 1:26 AM UTC)');
  assert.equal(formatResetTimeWithRelative('3h5m57s', null, observedAt), formatResetTimeWithRelative(limit.resetTime));
  assert.equal(isUsageLimitError('Quota exceeded'), true);
  assert.equal(isUsageLimitError('Resets in 4d 12h 30m.'), true);
  assert.equal(isUsageLimitError('Resets in 3 steps'), false);
});

test('weekly waits retain days for countdowns and explicit UTC timestamps', t => {
  t.mock.timers.enable({ apis: ['Date'], now: observedAt });
  const countdown = detectUsageLimit('Quota exceeded. Resets in 4d 12h 30m.');
  assert.equal(countdown.resetTime, '2026-12-15T10:50:36.009Z');
  assert.equal(calculateWaitTime(countdown.resetTime), 390_600_000);
  assert.equal(calculateWaitTime('4d 12h 30m'), 390_600_000);
  assert.equal(calculateWaitTime(weeklyReset), Date.parse(weeklyReset) - observedAt);
  assert.equal(calculateWaitTime('2026-12-14 12:19 UTC'), Date.parse('2026-12-14T12:19:00Z') - observedAt);
  assert.equal(detectUsageLimit('Quota reached. Resets at 2026-12-14 12:19 UTC.').resetTime, '2026-12-14T12:19:00.000Z');
  assert.equal(extractResetTime('2026-12-14T13:19:51+01:00'), '2026-12-14T12:19:51.000Z');
  assert.equal(calculateWaitTime('2026-12-10T20:00:00Z'), 0);
});

test('a weekly quota wait preserves the merge watcher’s remaining monitoring time', async t => {
  const hour = 3_600_000;
  const now = observedAt + 2 * hour;
  t.mock.timers.enable({ apis: ['Date'], now });
  const watcher = { watchStartedAt: observedAt, watchTimeoutHours: 24 };
  const events = [];
  const progress = createWatchProgress({ ...watcher, emit: event => events.push(event) });
  const waitOptions = { resetTime: weeklyReset, baseWaitMs: calculateWaitTime(weeklyReset), bufferMs: 2000, limitResumeCount: 1, maxAutoResumeIterations: 3, log: async () => {}, formatAligned: () => '' };
  const earliest = Date.parse(weeklyReset) + waitOptions.bufferMs;
  assert.equal(await announceUsageLimitWait({ ...waitOptions, maxJitterMs: 0 }), earliest);
  const resumeAt = await announceUsageLimitWait({ ...waitOptions, maxJitterMs: 3000 });
  assert.ok(resumeAt >= earliest && resumeAt < earliest + 3000);
  const waited = resumeAt - now;
  t.mock.timers.tick(waited);
  progress.excludeWait(waited);
  progress.startCheck(2);
  const timeout = () => evaluateWatchTimeout({ ...watcher, now: Date.now(), pausedMs: progress.pausedMs, checksCompleted: 1 });
  assert.equal(events[0].deadline, new Date(resumeAt + 22 * hour).toISOString());
  assert.equal(timeout(), null);
  t.mock.timers.tick(22 * hour);
  assert.match(timeout().message, /stopped after 24\.0h/);
});

test('solve continues only after the reset and restarts when Antigravity has no conversation ID', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hive-quota-4279-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'resume.mjs');
  await writeFile(fixture, 'console.log(JSON.stringify({ launchedAt: Date.now(), args: process.argv.slice(2) }));\n');
  for (const [sessionId, autoRestartOnLimitReset] of [
    ['fixture-session', false],
    [null, false],
    ['fixture-session', true],
  ]) {
    const script = `
      globalThis.use = name => import(name.replace(/@[^/]+$/, ''));
      const { showSessionSummary } = await import('./src/solve.results.lib.mjs');
      const { detectUsageLimit } = await import('./src/usage-limit.lib.mjs');
      const { setLogFile } = await import('./src/lib.mjs');
      setLogFile(${JSON.stringify(join(directory, 'solve.log'))});
      process.argv[1] = ${JSON.stringify(fixture)};
      const limit = detectUsageLimit('Individual quota reached. Resets in 1s.');
      globalThis.limitResetTime = limit.resetTime;
      console.log(JSON.stringify({ resetAt: Date.parse(limit.resetTime) }));
      await showSessionSummary(${JSON.stringify(sessionId)}, limit.isUsageLimit, { tool: 'antigravity', autoResumeOnLimitReset: true, autoRestartOnLimitReset: ${autoRestartOnLimitReset} }, 'https://github.com/hive-fixture/example/issues/1', ${JSON.stringify(directory)});
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: new URL('../', import.meta.url),
      env: { ...process.env, HIVE_MIND_LOG_DIR: directory, HIVE_MIND_LIMIT_RESET_BUFFER_MS: '100', HIVE_MIND_LIMIT_RESET_JITTER_MS: '0' },
    });
    const lines = stdout.split('\n');
    const { resetAt } = JSON.parse(lines.find(line => line.startsWith('{"resetAt":')));
    const { launchedAt, args } = JSON.parse(lines.find(line => line.startsWith('{"launchedAt":')));
    assert.ok(launchedAt >= resetAt + 100, 'continuation must wait for the full reset and buffer');
    const resumes = sessionId && !autoRestartOnLimitReset;
    assert.equal(args.includes('--resume'), Boolean(resumes));
    if (resumes) assert.equal(args[args.indexOf('--resume') + 1], sessionId);
    assert.equal(args[args.indexOf('--session-type') + 1], resumes ? 'auto-resume' : 'auto-restart');
    assert.equal(args[args.indexOf('--working-directory') + 1], directory);
  }
});

test('Antigravity usage is parsed before the text display cap and refreshed when a window resets', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: observedAt });
  const env = { HOME: '/hive-fixture/quota-4279', HIVE_MIND_USE_ROUTER: '0' };
  const first = ['Antigravity account usage'.padEnd(910, '-'), `Gemini Models\tWeekly Limit Remaining\t24%\t${weeklyReset}`, `Gemini Models\tFive Hour Limit Remaining\t95%\t${fiveHourReset}`, 'Expired Models\tWeekly Limit Remaining\t0%\t2026-12-01T10:00:00Z', `Other Models\tFive Hour Limit Remaining\t0%\t${fiveHourReset}`, 'Third Models\tFive Hour Limit Remaining\t0%\t2026-12-11T08:00:00Z', 'Fourth Models\tFive Hour Limit Remaining\t0%\t2026-12-11T07:55:00Z'].join('\n');
  const second = `Gemini Models\tFive Hour Limit Remaining\t95%\t${weeklyReset}`;
  const run = t.mock.fn(async () => ({ stdout: first }));
  const firstResult = await getCachedAntigravityLimits(false, { env, run });
  assert.equal(firstResult.usage.report.length, 900);
  assert.deepEqual(firstResult.usage.allModels, { percentage: 76, resetsAt: '2026-12-14T12:19:51.000Z', modelGroup: 'Gemini Models' });
  assert.deepEqual(firstResult.usage.currentSession, { percentage: 100, resetsAt: '2026-12-11T08:00:00.000Z', modelGroup: 'Third Models' });
  assert.equal(await getCachedAntigravityLimits(false, { env, run }), firstResult);
  assert.equal(run.mock.callCount(), 1);
  // Populate the cache shortly before the reset so normal TTL expiry cannot
  // account for the refresh at the exact reset boundary.
  t.mock.timers.setTime(Date.parse('2026-12-11T07:59:59Z'));
  await getCachedAntigravityLimits(false, { env, refresh: true, run: async () => ({ stdout: first }) });
  t.mock.timers.tick(1000);
  const refreshed = await getCachedAntigravityLimits(false, { env, run: async () => ({ stdout: second }) });
  assert.equal(refreshed.usage.currentSession.percentage, 5);
});

test('queue holds Antigravity at zero remaining and applies both configured strategies below exhaustion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: observedAt });
  const previous = { router: process.env.HIVE_MIND_USE_ROUTER, apiKey: process.env.GEMINI_API_KEY };
  process.env.HIVE_MIND_USE_ROUTER = '0';
  delete process.env.GEMINI_API_KEY;
  const short = QUEUE_CONFIG.thresholds.antigravity5Hour;
  const weekly = QUEUE_CONFIG.thresholds.antigravityWeekly;
  const overrides = [{ ...short }, { ...weekly }];
  t.after(() => {
    Object.assign(short, overrides[0]);
    Object.assign(weekly, overrides[1]);
    if (previous.router === undefined) delete process.env.HIVE_MIND_USE_ROUTER;
    else process.env.HIVE_MIND_USE_ROUTER = previous.router;
    if (previous.apiKey !== undefined) process.env.GEMINI_API_KEY = previous.apiKey;
    resetLimitCache();
  });
  const recorded = [];
  const queue = { verbose: false, recordThrottle: reason => recorded.push(reason) };
  const report = async (sessionRemaining, weeklyRemaining) =>
    getCachedAntigravityLimits(false, {
      refresh: true,
      run: async () => ({ stdout: `Gemini Models\tWeekly Limit Remaining\t${weeklyRemaining}%\t${weeklyReset}\nGemini Models\tFive Hour Limit Remaining\t${sessionRemaining}%\t${fiveHourReset}` }),
    });
  const check = (count = 0, locale = 'en') => checkApiLimits(queue, false, count, 'antigravity', { locale });

  Object.assign(short, { value: 0.618, strategy: 'reject' });
  Object.assign(weekly, { value: 0.97, strategy: 'dequeue-one-at-a-time' });
  await report(0, 100);
  assert.equal((await check()).rejected, false);
  assert.match((await check()).reasons[0], /Antigravity 5 hour session limit is 100%.*Resets/);
  assert.ok(recorded.includes('antigravity_5_hour_session_100'));
  assert.equal((await checkApiLimits(queue, false, 0, 'gemini')).ok, true);
  await report(100, 0);
  assert.match((await check(0, 'ru')).reasons[0], /100% недельного лимита Antigravity/);
  assert.ok(recorded.includes('antigravity_weekly_100'));

  await report(38, 100);
  assert.equal((await check()).rejected, true);
  short.strategy = 'enqueue';
  assert.equal((await check()).ok, false);
  assert.equal((await check()).rejected, false);
  await report(100, 2);
  assert.equal((await check()).ok, true);
  assert.equal((await check()).oneAtATime, true);
  assert.equal((await check(1)).ok, false);
  await report(100, 4);
  assert.equal((await check(1)).ok, true);
});
