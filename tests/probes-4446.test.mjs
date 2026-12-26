/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { boundedProbe, probeHealth } from '../src/lib/runtime/probe-deadline.mjs';

test('four abandoned observations settle independently and ignore late results', async () => {
  const abort = new AbortController();
  const calls = ['consumer', 'monitor', 'monitor', 'stops'].map(label => boundedProbe(label, () => new Promise(() => {}), abort.signal));
  assert.equal(probeHealth().pending.length, 4);
  abort.abort();
  await Promise.all(calls.map(p => assert.rejects(p, { name: 'AbortError' })));
  assert.deepEqual(probeHealth().pending, []);
});
for (const tty of [true, false]) {
  test(`real noninteractive probes settle and restore stdin (PTY=${tty})`, { skip: process.platform !== 'linux', timeout: 10000 }, () => {
    const file = 'experiments/issue-4446/tty.mjs';
    const result = tty ? spawnSync('script', ['-qec', `node ${file}`, '/dev/null']) : spawnSync(process.execPath, [file]);
    assert.equal(result.status, 0, String(result.stdout) + result.stderr);
    assert.match(String(result.stdout), new RegExp(`settled ${tty}`));
  });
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
