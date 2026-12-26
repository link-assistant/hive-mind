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
