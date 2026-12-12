/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getCachedAntigravityLimits, getCachedCodexLimits, getClaudeUsageLimits, getCodexUsageLimits } from '../src/limits.lib.mjs';
import { getSelectedRouterLimits } from '../src/limits-router.lib.mjs';
import { describeAuthenticatedLimitsFailure } from '../src/limits-unavailable.lib.mjs';
import { formatTelegramLimitsMessage } from '../src/telegram-limits-command.lib.mjs';
import { SolveQueue } from '../src/telegram-solve-queue.lib.mjs';

const render = (limits, queue = makeQueue()) => formatTelegramLimitsMessage(limits, queue, { locale: 'en' });
const unavailable = { success: false, failureKind: 'auth', error: 'Please re-authenticate.' };
const storedCodexPlan = { success: true, subscription: { source: 'stored-token', planType: 'prolite', endsAt: '2026-08-12T09:34:00Z' } };

function makeQueue({ byTool = {}, paused = [] } = {}) {
  const queue = new SolveQueue({ autoStart: false });
  queue.getExternalProcessingSnapshot = async () => ({ byTool, paused });
  return queue;
}

test('/limits hides inaccessible providers and stale metadata, but retains pending, running and paused queues', async () => {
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
  assert.doesNotMatch(message, /Claude limits|Current week|re-authenticate|ChatGPT|stored metadata|codex|Antigravity|Google AI Studio|qwen/i);
  assert.doesNotMatch(await render(limits), /Queues/);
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
  assert.doesNotMatch(message, /Limit Remaining|agent \(pending:/);
  for (const tool of ['claude', 'codex', 'antigravity']) assert.match(message, new RegExp(`${tool} \\(pending: 0, processing: 0\\)`));

  const empty = { success: true, usage: { currentSession: { percentage: null } } };
  const emptyMessage = await render({ claude: empty, codex: empty, codexSubscription: storedCodexPlan });
  assert.doesNotMatch(emptyMessage, /Queues|Claude|Codex|ChatGPT|Current week/);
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
  assert.doesNotMatch(await render({ antigravity: signedOut }), /Antigravity|Queues/);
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
  assert.doesNotMatch(await render({ claude: await claudeLimits(), codex: await codexLimits(), codexSubscription: storedCodexPlan }), /expired|Claude|Codex|ChatGPT|Queues/);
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
  assert.doesNotMatch(await render({ claude: await claudeLimits(), codex: await codexLimits(), codexSubscription: storedCodexPlan }), /Claude|Codex|ChatGPT|Queues/);
  fetch.mock.mockImplementation(async () => new globalThis.Response(null, { status: 403 }));
  assert.doesNotMatch(await render({ claude: await claudeLimits(), codex: await codexLimits() }), /Claude|Codex|403|Queues/);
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
