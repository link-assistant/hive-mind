/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCodexProcessFailure } from '../src/lib/agents/codex/runtime/process-exit.mjs';

const before = { path: '/group', version: 2, oomKills: 3 };
const after = { ...before, oomKills: 4, currentBytes: 1000, peakBytes: 2000, limitBytes: 2000 };
test('correlate the direct CLI kill with a fresh increment, never prescribe build changes without evidence', () => {
  const failure = buildCodexProcessFailure({ exitCode: 137, signal: 'SIGKILL', before, after, lastSample: { currentBytes: 1920, peakBytes: 1990, topProcesses: [{ name: 'codex', pid: 6, rssKiB: 12 }] } });
  assert.match(failure.message, /Codex.*likely killed by the OOM killer/);
  assert.match(failure.message, /memory.current=1920.*memory.peak=1990/);
  assert.match(failure.message, /codex.*12 KiB/);
  assert.doesNotMatch(failure.message, /reduce build/i);
  for (const stale of [before, { ...after, path: '/other' }]) {
    const { message } = buildCodexProcessFailure({ exitCode: 137, signal: 'SIGKILL', before, after: stale });
    assert.doesNotMatch(message, /likely killed|reduce build/i);
  }
});

test('RSS collection ignores vanished processes and never reads command lines', async () => {
  const { topProcesses } = await import('../src/lib/cli/solve/process-memory.mjs');
  const seen = [];
  const processes = await topProcesses({
    readdir: async () => ['self', '1', '2', '3', '4', '5', '6', '7'],
    readFile: async path => {
      seen.push(path);
      if (path === '/proc/4/status') throw new Error('gone');
      return 'Name:\tcodex\nVmRSS:\t ' + path.split('/')[2] + ' kB\n';
    },
  });
  assert.deepEqual(
    processes.map(row => row.pid),
    [7, 6, 5, 3, 2]
  );
  assert.ok(seen.every(path => path.endsWith('/status')));
});
