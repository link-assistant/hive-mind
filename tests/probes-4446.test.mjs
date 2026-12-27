/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { boundedProbe, probeHealth } from '../src/lib/runtime/probe-deadline.mjs';

test('the sanitizer cannot reinstall the command-stream release with the inherited TTY hang', () => {
  const { packages } = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const dependency = 'node_modules/command-stream';
  const nested = packages['node_modules/@link-foundation/sensitive-data-sanitizer/' + dependency];
  assert.equal((nested ?? packages[dependency]).version, packages[''].dependencies['command-stream']);
});

test('four abandoned observations settle independently and ignore late results', async () => {
  const abort = new AbortController();
  const calls = ['consumer', 'monitor', 'monitor', 'stops'].map(label => boundedProbe(label, () => new Promise(() => {}), abort.signal));
  assert.equal(probeHealth().pending.length, 4);
  abort.abort();
  await Promise.all(calls.map(p => assert.rejects(p, { name: 'AbortError' })));
  assert.deepEqual(probeHealth().pending, []);
});
for (const tty of [true, false]) {
  for (const direct of [false, true]) {
    const target = direct ? 'installed command-stream' : 'noninteractive probe';
    test(`${target} settles and restores stdin (PTY=${tty})`, { skip: process.platform !== 'linux', timeout: 10000 }, () => {
      const args = ['experiments/issue-4446/tty.mjs', ...(direct ? ['--upstream'] : [])];
      const result = tty ? spawnSync('script', ['-qec', 'node ' + args.join(' '), '/dev/null']) : spawnSync(process.execPath, args);
      assert.equal(result.status, 0, String(result.stdout) + result.stderr);
      assert.match(String(result.stdout), new RegExp(`settled ${tty}`));
    });
  }
}

import { createStopWatch } from '../src/lib/sessions/monitor/stop-watch.mjs';
import { wrapDollarWithGhRetry } from '../src/lib/github/rate-limit.mjs';
test('blocked Docker inventory cannot strand pending stops or retain a stale scan guard', async () => {
  const sessions = new Map([['session-4446', { isolationBackend: 'docker', stopPending: { force: true } }]]);
  const stopped = [],
    errors = [];
  const watch = createStopWatch({
    sessions,
    busy: new Set(),
    getRunner: async () => ({ listRunningDockerNames: () => new Promise(() => {}) }),
    stop: async name => {
      stopped.push(name);
      return {};
    },
    onError: error => errors.push(error.name),
    inventoryTimeoutMs: 10,
  });
  const keep = setInterval(() => {}, 100);
  try {
    await Promise.all([watch(), watch()]);
    assert.deepEqual(errors, ['TimeoutError']);
    assert.deepEqual(stopped, ['session-4446']);
    assert.deepEqual(probeHealth().pending, []);
  } finally {
    clearInterval(keep);
  }
});
test('deadline-bound gh queries never borrow stdin and stop waiting on lost child completion', async () => {
  let bound;
  const tag = wrapDollarWithGhRetry(options => {
    bound = options;
    return () => new Promise(() => {});
  });
  const controller = new AbortController();
  const request = tag({ signal: controller.signal })`gh api user`;
  setImmediate(() => controller.abort());
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(bound.stdin, 'ignore');
  assert.equal(bound.interactive, false);
});

import { resolveStatusQueryFailure } from '../src/lib/sessions/monitor/status-query.mjs';
import { resolveOomKilledState } from '../src/lib/sessions/monitor/oom.mjs';
test('unavailable Docker evidence does not authorize completion or replacement', async () => {
  const info = { isolationBackend: 'docker', statusQueryErrorCount: 4 };
  const runner = { inspectDockerContainerState: async () => null, checkBackendSessionAlive: async () => null };
  const unknown = await resolveStatusQueryFailure('demo', info, 'timeout', { runner });
  assert.equal(unknown.unverifiedRunning, true);
  const sticky = await resolveOomKilledState('demo', info, { status: 'executing', oomKilled: true }, { runner });
  assert.equal(sticky.running, true);
  assert.equal(sticky.unverifiedRunning, true);
  runner.inspectDockerContainerState = async () => 'removed';
  const gone = await resolveStatusQueryFailure('demo', info, 'timeout', { runner });
  assert.equal(gone.statusResult.containerRemoved, true);
});

import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { monitorSessions, resetSessionMonitorForTests, trackSession } from '../src/lib/sessions/monitor/index.mjs';

test('concurrent admission, two monitors and stop inventory recover independently under a healthy heartbeat', { timeout: 5000 }, async t => {
  resetSessionMonitorForTests();
  t.after(resetSessionMonitorForTests);
  const late = [];
  const hung = () => new Promise(resolve => late.push(resolve));
  const sessions = new Map();
  const edits = [];
  const bot = { telegram: { editMessageText: async (chat, id) => edits.push(id) } };
  const isolationRunner = { isExecutingSessionStatus: () => false, isTerminalSessionStatus: () => true, inspectDockerContainerState: async () => null };
  const poll = (name, statusProvider) => monitorSessions(bot, false, { onlySession: name, probeTimeoutMs: 40, statusProvider, isolationRunner, dockerContainerSizeProvider: async () => null, reportLivePullRequestLink: async () => null, hostDiskProvider: async () => null, removeDockerContainer: async () => ({ success: true }) });
  for (const n of [1, 2]) {
    const name = 'monitor-' + n;
    const info = { chatId: 1, messageId: n, startTime: new Date(), command: 'solve', tool: 'claude', isolationBackend: 'docker', sessionId: name, containerSeenAt: new Date().toISOString(), locale: 'en' };
    sessions.set(name, info);
    trackSession(name, info, false);
  }
  const stopped = [];
  const watch = createStopWatch({
    sessions: new Map([['stop-me', { isolationBackend: 'docker', stopPending: { force: true } }]]),
    busy: new Set(),
    getRunner: async () => ({ listRunningDockerNames: hung }),
    stop: async name => {
      stopped.push(name);
      return {};
    },
    onError: () => {},
    inventoryTimeoutMs: 40,
  });
  const starts = [];
  const queue = new SolveQueue({
    autoStart: false,
    probeTimeoutMs: 40,
    executeCallback: async item => {
      starts.push(item.id);
      queue.isRunning = false;
      return { success: true, sessionId: 'new' };
    },
  });
  queue.checkSystemResources = queue.checkApiLimits = async () => ({ ok: true });
  queue.getExternalProcessingSnapshot = hung;
  const item = queue.enqueue({ tool: 'codex', url: 'https://github.com/a/b', args: [] });
  let polls = 0;
  queue.sleep = async () => {
    if (++polls > 1) {
      queue.isRunning = false;
      return;
    }
    queue.getExternalProcessingSnapshot = async () => ({ byTool: {}, total: 0 });
  };
  const keep = setInterval(() => {}, 50);
  t.after(() => clearInterval(keep));
  const work = Promise.all([queue.runConsumer(), watch(), ...Array.from(sessions.keys(), name => poll(name, hung))]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.length, 4);
  assert.equal(probeHealth().pending.filter(p => p.operation === 'monitor').length, 2);
  await work;
  assert.deepEqual(stopped, ['stop-me']);
  assert.deepEqual(starts, [item.id]);
  assert.deepEqual(edits, []);
  assert.ok(probeHealth().degraded);
  for (const resolve of late) resolve({ exists: true, status: 'executed', exitCode: 1, byTool: {}, total: 0 });
  const success = async () => ({ exists: true, status: 'executed', exitCode: 0, dockerState: 'exited' });
  for (const name of sessions.keys()) await Promise.all([poll(name, success), poll(name, success)]);
  assert.deepEqual(edits.sort(), [1, 2]);
  assert.deepEqual(probeHealth().pending, []);
});

import { readProbeHealth } from '../src/hive-manager/task/lib/probe-health.mjs';
import { observeWork } from '../src/lib/runtime/probe-deadline.mjs';
test('manager re-ages independent guards and keeps distinct session deadlines after later progress', () => {
  const guard = observeWork('monitor', 'worker');
  const session = '67263ea6-14a0-4d69-9744-010d8161a3d3';
  for (let i = 0; i < 34; i++) observeWork('session status', session)('timeout');
  observeWork('session status', session)();
  const snapshot = probeHealth();
  guard();
  snapshot.degraded = false;
  snapshot.providers = { codex: { checkedAt: snapshot.sampledAt, source: 'SECRET' } };
  snapshot.pending.push({ operation: 'SECRET', session: 'SECRET', since: 1 });
  snapshot.last.consumer = { outcome: 'settled', at: snapshot.sampledAt };
  const instance = { health: JSON.stringify(snapshot) };
  const read = readProbeHealth(instance, snapshot.sampledAt + 121000);
  assert.ok(read.degraded);
  assert.equal(read.last.consumer.ageMs, 121000);
  assert.ok(read.pending.some(p => p.operation === 'monitor' && p.ageMs >= 121000));
  assert.equal(read.last['session status'].outcome, 'settled');
  assert.ok(read.last['session status'].timeouts >= 34);
  assert.equal(read.failures.length, 32);
  assert.ok(read.failures.every(event => event.session === session));
  assert.doesNotMatch(JSON.stringify(read), /SECRET/);
});
