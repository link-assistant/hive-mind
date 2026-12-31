/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { codexStatePaths, linkCodexTaskAuth, prepareCodexOperatorAuth, reconcileOperatorAuth } from '../src/codex-state/shared.mjs';
import { quotaUsable, registerWait, checkWait, signalAuthReady, waitForCodexAccess } from '../src/codex-state/limit-recovery.mjs';
import { diagnoseRevocation, filterAuthErrors } from '../src/codex-state/daemon.mjs';

const secret = 'synthetic-secret';
const privateText = secret + ' https://example.invalid/oauth code=12345 user@example.invalid account_id=abc Authorization: Bearer synthetic';
const good = { success: true, usage: { allModels: { percentage: 10 }, currentSession: { percentage: 5 } }, raw: { privateText } };
const bad = { ...good, usage: { allModels: { percentage: 100 } } };
const first = '10000000-0000-4000-8000-000000000001.0';
const second = '20000000-0000-4000-8000-000000000002.0';
const days = 3 * 86400000;
async function fixture(t) {
  const home = await fs.mkdtemp(join(tmpdir(), 'codex-wait-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const operator = join(home, '.codex');
  const directory = codexStatePaths(home).auth;
  const source = join(operator, 'auth.json');
  const shared = join(directory, 'auth.json');
  await fs.mkdir(operator, { mode: 0o700 });
  await fs.writeFile(source, JSON.stringify({ access_token: privateText }), { mode: 0o600 });
  await prepareCodexOperatorAuth(operator, directory);
  return { home, operator, directory, source, shared };
}

test('logout revokes the bind-mounted file before another preflight, then operator login reaches the running task', async t => {
  const { home, operator, directory, source, shared } = await fixture(t);
  const task = join(home, 'task');
  await fs.mkdir(task, { mode: 0o700 });
  await linkCodexTaskAuth(task, directory);
  await fs.unlink(source);
  await reconcileOperatorAuth({ env: {}, home });
  await assert.rejects(fs.stat(shared), { code: 'ENOENT' });
  await prepareCodexOperatorAuth(operator, directory);
  await assert.rejects(fs.lstat(source), { code: 'ENOENT' });
  await assert.rejects(fs.stat(join(task, 'auth.json')), { code: 'ENOENT' });
  await fs.writeFile(source, '{"token":"fresh"}', { mode: 0o600 });
  await reconcileOperatorAuth({ env: {}, home });
  assert.equal(await fs.readFile(join(task, 'auth.json'), 'utf8'), '{"token":"fresh"}');
  await fs.unlink(source);
  await prepareCodexOperatorAuth(operator, directory);
  await assert.rejects(fs.stat(shared), { code: 'ENOENT' });
});

test('one verified event wakes multiple persistent waiters in order once across restarts', async t => {
  const { directory, shared } = await fixture(t);
  let time = Date.now();
  let calls = 0;
  const events = [];
  const options = {
    now: () => time,
    log: event => events.push(event),
    verify: async () => {
      calls++;
      return good;
    },
  };
  await registerWait(directory, second, time + days, time);
  await registerWait(directory, first, time + days, time);
  assert.equal(await checkWait(directory, first, options), 'waiting');
  await fs.writeFile(shared, '{"token":"fresh"}');
  assert.equal(await checkWait(directory, second, options), 'waiting');
  const restarted = await import('../src/codex-state/limit-recovery.mjs?restart');
  const results = await Promise.all([checkWait(directory, first, options), restarted.checkWait(directory, first, options)]);
  assert.deepEqual(results.sort(), ['duplicate', 'resume']);
  time += 1000;
  assert.equal(await restarted.checkWait(directory, second, options), 'resume');
  await signalAuthReady(directory);
  await registerWait(directory, second, time + days, time);
  assert.equal(await restarted.checkWait(directory, second, options), 'duplicate');
  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  assert.doesNotMatch(events.join('') + (await fs.readFile(join(directory, 'limit-waiters.json'), 'utf8')), /synthetic|token|oauth|12345|example.invalid|account_id|Bearer|privateText/);
});

test('blocked, failed or changed-during-verification auth never consumes a claim, reset verifies without a file event', async t => {
  const { directory, shared } = await fixture(t);
  let time = Date.now();
  const options = { now: () => time, log: event => assert.doesNotMatch(event, /synthetic|oauth|Bearer|account_id/), verify: async () => bad };
  await registerWait(directory, first, time + 10000, time);
  await signalAuthReady(directory);
  assert.equal(await checkWait(directory, first, options), 'waiting');
  await signalAuthReady(directory);
  assert.equal(
    await checkWait(directory, first, {
      ...options,
      verify: async () => {
        throw new Error(privateText);
      },
    }),
    'waiting'
  );
  await signalAuthReady(directory);
  assert.equal(
    await checkWait(directory, first, {
      ...options,
      verify: async () => {
        await fs.writeFile(shared, '{}');
        return good;
      },
    }),
    'waiting'
  );
  assert.equal(await checkWait(directory, first, options), 'waiting');
  time += 10000;
  assert.equal(await checkWait(directory, first, { ...options, verify: async () => good }), 'resume');
  assert.equal(quotaUsable({ ...good, additionalRateLimits: [{ limitReached: true }] }), false);
  assert.equal(quotaUsable({ success: true }), false);
});

test('a task restart reattaches to a shared days-long wait and successful login overrides the deadline', { timeout: 5000 }, async t => {
  const { directory, source, home } = await fixture(t);
  const env = { HIVE_MIND_PARENT_SESSION_ID: randomUUID() };
  const options = { env, directory, iteration: 2, verify: async () => good };
  assert.equal(await waitForCodexAccess({ ...options, waitMs: days, sleep: async () => ({ interrupted: true }) }), 'interrupted');
  await fs.unlink(source);
  await fs.writeFile(source, '{"token":"new login"}', { mode: 0o600 });
  await reconcileOperatorAuth({ env: {}, home });
  let restored;
  const original = {
    ...options,
    iteration: 0,
    restore: true,
    onRestore: value => {
      restored = value;
    },
  };
  assert.equal(await waitForCodexAccess(original), 'resume');
  assert.equal(restored, 2);
  assert.equal(await waitForCodexAccess(original), 'duplicate');
  assert.equal(await waitForCodexAccess({ ...options, restore: true }), 'duplicate');
  assert.equal(await waitForCodexAccess({ ...options, iteration: 3, restore: true }), 'none');
});

test('stale app-server diagnosis distinguishes fresh storage, strips provider diagnostics and never retries revoked OAuth', async () => {
  for (const error of ['account/read failed refresh token was revoked', '401 Unauthorized invalidated oauth', 'token_revoked']) {
    let revoked = false;
    const safe = filterAuthErrors(error + ' ' + privateText, 'stderr', () => {
      revoked = true;
    });
    assert.equal(revoked, true);
    const report = await diagnoseRevocation(async () => good);
    assert.match(report, /daemon restart.*69820.*54184/);
    assert.doesNotMatch(safe + report, /synthetic|oauth|Bearer|account_id|example.invalid|12345/);
  }
  assert.match(
    await diagnoseRevocation(async () => {
      throw new Error(privateText);
    }),
    /could not be verified/
  );
});

test('host daemon diagnostics after login trigger one independent check with no log contents', async t => {
  const { operator } = await fixture(t);
  const { daemonProbe } = await import('../src/codex-state/daemon.mjs');
  const reports = [];
  let time = Date.now();
  const probe = daemonProbe(operator, { now: () => time, verify: async () => good, warn: message => reports.push(message) });
  const dir = join(operator, 'app-server-daemon');
  await fs.mkdir(dir);
  await fs.writeFile(join(dir, 'daemon.stderr.log'), '401 invalidated oauth ' + privateText);
  await probe();
  time += 60000;
  await probe();
  assert.equal(reports.length, 1);
  assert.match(reports[0], /daemon restart.*69820.*54184/);
  assert.doesNotMatch(reports[0], /synthetic|oauth|Bearer|account_id|example.invalid|12345/);
});

test('a task verifies quota recovery without the operator link or an auth-file change', async t => {
  const { home, directory, shared } = await fixture(t);
  const saved = process.env;
  process.env = { ...saved, HOME: home, HIVE_MIND_PARENT_SESSION_ID: randomUUID(), CODEX_HOME: join(home, 'task'), HIVE_MIND_USE_ROUTER: '0' };
  delete process.env.CODEX_AUTH_HOME;
  delete process.env.HIVE_MIND_CODEX_AUTH_IDENTITY;
  t.after(() => {
    process.env = saved;
  });
  await fs.writeFile(shared, JSON.stringify({ tokens: { access_token: secret } }));
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    return globalThis.Response.json({ rate_limit: { allowed: true, primary_window: { used_percent: 5, limit_window_seconds: 18000 } } });
  });
  const time = Date.now();
  await registerWait(directory, first, time + days, time);
  assert.equal(await checkWait(directory, first, { now: () => time + 61000 }), 'resume');
  assert.equal(fetch.mock.callCount(), 1);
  await registerWait(directory, second, time, time + 62000);
  assert.equal(await checkWait(directory, second, { now: () => time + 62000 }), 'resume');
  assert.equal(fetch.mock.callCount(), 2);
});

test('daemon probes surface unsafe logs once, continue to the legacy file, and recognize split warnings', async t => {
  const { operator } = await fixture(t);
  const { daemonProbe } = await import('../src/codex-state/daemon.mjs');
  const reports = [];
  let time = Date.now();
  const probe = daemonProbe(operator, { now: () => time, verify: async () => good, warn: message => reports.push(message) });
  const dir = join(operator, 'app-server-daemon');
  await fs.mkdir(dir);
  await fs.symlink('untrusted', join(dir, 'daemon.stderr.log'));
  const legacy = join(dir, 'app-server.stderr.log');
  await fs.writeFile(legacy, privateText + ' refresh token was ');
  await probe();
  time += 5000;
  await fs.appendFile(legacy, 'revoked');
  await probe();
  assert.equal(reports.length, 2);
  assert.match(reports[0], /diagnostics.*ELOOP/);
  assert.match(reports[1], /daemon restart/);
  assert.doesNotMatch(reports.join(' '), /synthetic|oauth|Bearer|account_id|example.invalid|12345/);
});

test('quota verification cannot drop an exhausted or malformed window alongside a usable one', () => {
  for (const percentage of ['100', 'unknown', false, [], ' ', '50%']) {
    assert.equal(quotaUsable({ ...good, usage: { ...good.usage, allModels: { percentage } } }), false);
  }
  assert.equal(quotaUsable({ ...good, additionalRateLimits: {} }), false);
  assert.equal(quotaUsable({ ...good, raw: { rate_limit: { allowed: 'false' } } }), false);
  assert.equal(quotaUsable({ ...good, additionalRateLimits: [null] }), false);
  assert.equal(quotaUsable({ ...good, usage: { ...good.usage, allModels: { percentage: '0' } } }), true);
});
