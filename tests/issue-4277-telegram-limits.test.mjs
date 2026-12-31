/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getCachedAntigravityLimits, getCachedCodexLimits, getClaudeUsageLimits, getCodexUsageLimits } from '../src/lib/limits/index.mjs';
import { getSelectedRouterLimits } from '../src/lib/limits/router.mjs';
import { describeAuthenticatedLimitsFailure } from '../src/lib/limits/unavailable.mjs';
import { formatTelegramLimitsMessage } from '../src/lib/telegram/commands/telegram-limits-command.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';

const render = (limits, queue = makeQueue()) => formatTelegramLimitsMessage(limits, queue, { locale: 'en', detailed: true });
const unavailable = { success: false, failureKind: 'auth', error: 'Please re-authenticate.' };
const storedCodexPlan = { success: true, subscription: { source: 'stored-token', planType: 'prolite', endsAt: '2026-08-12T09:34:00Z' } };

function makeQueue({ byTool = {}, paused = [] } = {}) {
  const queue = new SolveQueue({ autoStart: false });
  queue.getExternalProcessingSnapshot = async () => ({ byTool, paused });
  return queue;
}

test('/limits shows inaccessible providers without stale metadata, but retains pending, running and paused queues', async () => {
  const queue = makeQueue({ byTool: { agent: 1 }, paused: [{ tool: 'gemini' }] });
  queue.queues.claude.push({});
  const limits = {
    claude: unavailable,
    codex: unavailable,
    antigravity: { success: false, error: 'Check Gemini API key usage in Google AI Studio.' },
    codexSubscription: storedCodexPlan,
    disk: { success: true, diskSpace: { usedBytes: 512, totalBytes: 1024, usedPercentage: 50 } },
  };
  const message = await render(limits, queue);
  assert.match(message, /Disk space/i);
  assert.match(message, /claude \(pending: 1, processing: 0\)/);
  assert.match(message, /agent \(pending: 0, processing: 1\)/);
  assert.match(message, /gemini \(pending: 0, processing: 0, ⏸ Paused: 1\)/i);
  assert.doesNotMatch(message, /Current week|re-authenticate|ChatGPT|stored metadata|Google AI Studio/i);
  assert.match(await render(limits), /Sign-in required. Run codex login/);
});

test('/limits shows tracked work for tools whose queues have not been opened', async () => {
  const queue = new SolveQueue({
    autoStart: false,
    getToolProcessSnapshot: async () => [],
    getRunningSessionItems: async () => [
      { tool: 'opencode', sessionName: 'opencode-task', status: 'running' },
      { tool: 'copilot', sessionName: 'copilot-task', status: 'paused' },
    ],
  });
  assert.deepEqual(queue.queues.opencode, []);
  assert.equal(queue.queues.copilot, undefined);
  const message = await render({}, queue);
  assert.match(message, /opencode \(pending: 0, processing: 1\)/);
  assert.match(message, /copilot \(pending: 0, processing: 0, ⏸ Paused: 1\)/i);
  assert.match(message, /claude[\s\S]*codex[\s\S]*antigravity/i);
});

test('/limits uses provider windows to keep idle queues eligible', async () => {
  const resetsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const antigravity = await getCachedAntigravityLimits(false, { env: { HOME: '/test/4277-active' }, run: async () => ({ stdout: `Gemini Models\tFive Hour Limit Remaining\t95%\t${resetsAt}` }) });
  const message = await render({
    claude: { success: true, usage: { currentSession: { percentage: 15, resetsAt } } },
    codex: { success: true, usage: { allModels: { percentage: 0, resetsAt } } },
    antigravity,
  });
  assert.match(message, /[▓░]+ 80% passed\n[▓░│]+ 15% used/);
  assert.match(message, /[▓░]+ 99% passed\n[▓░│]+ 0% used/);
  assert.match(message, /Antigravity\n\n```\nGemini Models\n5 hour session\n[▓░]+ 80% passed\n[▓░│]+ 5% used\nResets in .*UTC\)/);
  assert.doesNotMatch(message, /Limit Remaining/);
  for (const tool of ['claude', 'codex', 'antigravity']) assert.match(message, new RegExp(`${tool} \\(pending: 0, processing: 0\\)`));

  const empty = { success: true, usage: { currentSession: { percentage: null } } };
  const emptyMessage = await render({ claude: empty, codex: empty, codexSubscription: storedCodexPlan });
  assert.doesNotMatch(emptyMessage, /ChatGPT|Current week/);
});

test('/limits uses the available Codex meter when the account has no primary quota windows', async t => {
  const now = Date.parse('2026-12-11T03:46:03Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const codex = {
    success: true,
    additionalRateLimits: [{ limitName: 'Spark', currentSession: { percentage: 0, windowSeconds: 10800, resetsAt: '2026-12-11T05:46:03Z' } }],
  };
  const message = await render({ codex });
  assert.match(message, /Spark\nsession\n[▓░]+ 33% passed\n[▓░│]+ 0% used\nResets in 2h 0m \(Dec 11, 5:46am UTC\)/);
  assert.match(message, /codex \(pending: 0, processing: 0\)/);
  const invalid = { success: true, usage: { currentSession: { percentage: '' }, allModels: { percentage: 'unavailable' } } };
  assert.doesNotMatch(await render({ claude: invalid, codex: invalid }), /NaN/i);
});

test('/limits drops quota and retry notices if credentials expire between collection and rendering', async t => {
  const now = 1760000000000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const authExpiresAt = now + 1000;
  const limits = {
    claude: { success: true, usage: { currentSession: { percentage: 10 } }, authExpiresAt },
    codex: { success: false, failureKind: 'temporary', authenticated: true, provider: 'codex', httpStatus: 503, cause: 'http', authExpiresAt },
  };
  assert.match(await render(limits), /Claude 5 hour session[\s\S]*Codex limits are temporarily unavailable/);
  t.mock.timers.tick(1000);
  assert.match(await render(limits), /Sign-in required[\s\S]*Sign-in required/);
});

test('Antigravity failures require recent account evidence and sign-out discards it immediately', async () => {
  const base = { env: { HOME: '/test/4277-auth' } };
  const query = run => getCachedAntigravityLimits(false, { ...base, run });
  const http503 = async () => {
    throw Object.assign(new Error('CLI failed'), { stderr: Buffer.alloc(0), stdout: 'Failed to get usage: HTTP status 503' });
  };
  assert.equal(describeAuthenticatedLimitsFailure(await query(http503)), null);
  assert.equal((await query(async () => ({ stdout: 'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-14T12:19:51Z' }))).success, true);
  assert.match(await render({ antigravity: await query(http503) }), /Antigravity limits are temporarily unavailable \(HTTP 503\)/);
  const signedOut = await query(async () => ({ stderr: 'Please sign in to Antigravity first.' }));
  assert.equal(signedOut.success, false);
  assert.match(await render({ antigravity: signedOut }), /Antigravity[\s\S]*Sign-in required. Run agy login --no-browser/);
  assert.equal(describeAuthenticatedLimitsFailure(await query(http503)), null);
  for (const run of [
    async () => ({ stdout: 'Gemini Models\tWeekly Limit Remaining\t101%\t2026-12-14T12:19:51Z\nGemini Models\tFive Hour Limit Remaining\t0%\tinvalid' }),
    async () => {
      throw Object.assign(new Error('missing binary'), { code: 'ENOENT' });
    },
  ])
    assert.equal((await query(run)).success, false);
});

test('live OAuth limits alone can report endpoint errors during a failure', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hive-4277-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentialPath = join(dir, 'claude.json');
  const authPath = join(dir, 'codex.json');
  const token = exp => `fixture.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.fixture`;
  const setTokens = async exp => {
    await writeFile(credentialPath, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture', expiresAt: exp * 1000 } }));
    await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token(exp) } }));
  };
  const nowSeconds = Math.floor(Date.now() / 1000);
  const codexLimits = () => getCodexUsageLimits(false, authPath, 'http://127.0.0.1');
  const claudeLimits = () => getClaudeUsageLimits(false, credentialPath);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new globalThis.Response(null, { status: 503 }));
  await setTokens(nowSeconds - 1);
  const expiredClaude = await claudeLimits();
  const expiredCodex = await codexLimits();
  assert.match(expiredClaude.error, /Claude authentication expired/);
  assert.match(expiredCodex.error, /Codex authentication expired/);
  assert.doesNotMatch(await render({ claude: expiredClaude, codex: expiredCodex, codexSubscription: storedCodexPlan }), /expired|ChatGPT/);
  assert.equal(fetch.mock.callCount(), 0);

  await setTokens(nowSeconds + 3600);
  const notice = await render({ claude: await claudeLimits(), codex: await codexLimits(), codexSubscription: storedCodexPlan });
  assert.match(notice, /Claude limits are temporarily unavailable \(HTTP 503\)/);
  assert.match(notice, /Codex limits are temporarily unavailable \(HTTP 503\)/);
  assert.doesNotMatch(notice, /ChatGPT|stored metadata/);
  fetch.mock.mockImplementation(async () => {
    throw new globalThis.DOMException('deadline', 'TimeoutError');
  });
  assert.match(await render({ codex: await codexLimits() }), /temporarily unavailable \(request timed out\)/);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
  assert.match(await render({ claude: await claudeLimits() }), /Usage API access has reached rate limit/);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 401 }));
  const rejectedClaude = await claudeLimits();
  const rejectedCodex = await codexLimits();
  for (const result of [rejectedClaude, rejectedCodex]) {
    assert.equal(result.failureKind, 'auth');
    assert.equal(result.httpStatus, 401);
    assert.match(result.error, /rejected the credentials/);
    assert.doesNotMatch(result.error, /expired/);
  }
  assert.doesNotMatch(await render({ claude: rejectedClaude, codex: rejectedCodex, codexSubscription: storedCodexPlan }), /ChatGPT/);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 403 }));
  assert.doesNotMatch(await render({ claude: await claudeLimits(), codex: await codexLimits() }), /403/);
});

test('cached quota stops qualifying when its unchanged access token expires', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hive-4277-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authPath = join(dir, 'auth.json');
  const now = 1760000000000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const claims = Buffer.from(JSON.stringify({ exp: now / 1000 + 1 })).toString('base64url');
  await writeFile(authPath, JSON.stringify({ tokens: { access_token: `fixture.${claims}.fixture` } }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json({ rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000 } } }));
  const fetchLimits = () => getCodexUsageLimits(false, authPath, 'http://127.0.0.1');
  const getLimits = () => getCachedCodexLimits(false, { authPath, fetchLimits });
  assert.equal((await getLimits()).success, true);
  t.mock.timers.tick(1000);
  assert.equal((await getLimits()).failureKind, 'auth');
  assert.equal(fetch.mock.callCount(), 1);
});

test('a configured Router client can only report temporary errors after upstream quota was verified', async t => {
  const env = { HIVE_MIND_USE_ROUTER: '1', HIVE_MIND_ROUTER_URL: 'https://router.example.test', HIVE_MIND_ROUTER_TOKEN: 'synthetic-router-client' };
  t.mock.timers.enable({ apis: ['Date'] });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new globalThis.Response(null, { status: 503 }));
  const getLimits = () => getSelectedRouterLimits('codex', { env });
  assert.equal(describeAuthenticatedLimitsFailure(await getLimits()), null);
  fetch.mock.mockImplementation(async () => globalThis.Response.json({ schema_version: 1, subscriptions: [{ provider: 'openai', state: 'available', windows: [{ name: 'primary', used_percentage: 0, window_seconds: 18000 }] }] }));
  assert.equal((await getLimits()).success, true);
  t.mock.timers.tick(10001);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 503 }));
  assert.match(await render({ codex: await getLimits() }), /temporarily unavailable \(HTTP 503\)/);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 401 }));
  assert.equal(describeAuthenticatedLimitsFailure(await getLimits()), null);
});

test('Router uses the same quota eligibility for both normal and temporary responses', async t => {
  const env = { HIVE_MIND_USE_ROUTER: '1', HIVE_MIND_ROUTER_URL: 'https://router.example.test', HIVE_MIND_ROUTER_TOKEN: 'synthetic-router-additional-meters' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T03:46:03Z') });
  const subscriptions = [
    { provider: 'anthropic', state: 'available', windows: [{ name: 'five_hour', used_percentage: 0, resets_at: '2026-12-11T07:46:03Z' }] },
    {
      provider: 'openai',
      state: 'available',
      windows: [],
      additional_limits: [{ limit_name: 'Spark', windows: [{ name: 'primary', used_percentage: 0, window_seconds: 18000, resets_at: '2026-12-11T07:46:03Z' }] }],
    },
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json({ schema_version: 1, subscriptions }));
  const message = async () => render({ claude: await getSelectedRouterLimits('claude', { env }), codex: await getSelectedRouterLimits('codex', { env }) });
  assert.match(await message(), /Spark\nsession\n[▓░]+ 20% passed\n[▓░│]+ 0% used/);
  t.mock.timers.tick(10001);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 429 }));
  const retry = await message();
  for (const [label, tool] of [
    ['Claude', 'claude'],
    ['Codex', 'codex'],
  ]) {
    assert.match(retry, new RegExp(`${label} limits are temporarily unavailable \\(HTTP 429\\)`));
    assert.match(retry, new RegExp(`${tool} \\(pending: 0, processing: 0\\)`));
  }
});

test('/limits separates credential read problems from provider rejection, without caching a failed read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authPath = join(dir, 'auth.json');
  await writeFile(authPath, '{"bad":"PRIVATE"');
  const result = await getCachedCodexLimits(false, { authPath });
  const queue = makeQueue({ byTool: { codex: 1 } });
  const text = await render({ codex: result, claude: { ...unavailable, httpStatus: 401 }, antigravity: { success: false, failureKind: 'unavailable' } }, queue);
  assert.match(text, /Authentication storage incomplete/);
  assert.match(text, /claude auth login/);
  assert.match(text, /codex \(pending: 0, processing: 1\)/);
  assert.doesNotMatch(text, /PRIVATE|codex login|agy login|0% used/);
  const retried = await getCachedCodexLimits(false, { authPath, fetchLimits: async () => ({ success: true }) });
  assert.equal(retried.success, true);
});

test('fresh Router recovery bypasses a prior display read and a late response cannot replace its denial', async t => {
  const env = { HIVE_MIND_USE_ROUTER: '1', HIVE_MIND_ROUTER_URL: 'https://router.example.test', HIVE_MIND_ROUTER_TOKEN: 'fixture-fresh-denial' };
  const reply = allowed => globalThis.Response.json({ schema_version: 1, subscriptions: [{ provider: 'openai', state: 'available', allowed, windows: [{ name: 'primary', used_percentage: 12 }] }] });
  const slow = Promise.withResolvers();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => (++count === 1 ? slow.promise : reply(false)));
  const display = getSelectedRouterLimits('codex', { env });
  const fresh = getSelectedRouterLimits('codex', { env, fresh: true });
  await new Promise(resolve => setImmediate(resolve));
  slow.resolve(reply(true));
  const [before, after] = await Promise.all([display, fresh]);
  assert.equal(count, 2);
  const { quotaUsable } = await import('../src/codex-state/limit-recovery.mjs');
  assert.equal(quotaUsable(before), true);
  assert.equal(quotaUsable(after), false);
  assert.equal(quotaUsable(await getSelectedRouterLimits('codex', { env })), false);
});

test('Antigravity network disruption keeps recently confirmed authentication until explicit logout', async () => {
  const query = run => getCachedAntigravityLimits(false, { env: { HOME: '/test/4461-interruption' }, run });
  const lost = async () => ({ stderr: 'read ECONNRESET' });
  assert.equal((await query(async () => ({ stdout: 'Gemini Models\tWeekly Limit Remaining\t0%\t2099-12-14T12:19:51Z' }))).success, true);
  assert.equal((await query(lost)).authenticated, true);
  const denied = await query(async () => ({ stderr: 'HTTP 401: sign in required' }));
  assert.equal(denied.failureKind, 'auth');
  assert.equal((await query(lost)).authenticated, false);
});
