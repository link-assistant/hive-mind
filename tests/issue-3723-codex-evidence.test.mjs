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

test('failed trace keeps every telemetry record and account field, masks credentials and links each uploaded part', async t => {
  const { captureFailureTrace } = await import('../src/lib/agents/codex/failure-trace.mjs');
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await fs.mkdtemp(tmpdir() + '/codex-test-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logs = [];
  const credential = 'ghp_' + 'X1a2'.repeat(9);
  const line = 'INFO codex_otel user.email="test@example.org" user.account_id="abcd" 🎯\n';
  const raw = Buffer.from(line.repeat(140) + '\nDEBUG Resumed rollout\n' + credential);
  let sanitized;
  const upload = async ({ logFile, sanitize }) => {
    const stats = await sanitize({ sourcePath: logFile, destPath: dir + '/masked', chunkBytes: 512, thresholdBytes: 1, workerHeapMb: 88 });
    assert.equal(stats.worker, true);
    sanitized = await fs.readFile(dir + '/masked', 'utf8');
    return { success: true, parts: [{ url: 'https://example.org/1' }, { url: 'https://example.org/2' }] };
  };
  assert.equal(captureFailureTrace({ argv: {} }), null);
  const trace = captureFailureTrace({ argv: { attachLogs: true }, log: line => logs.push(line), upload, root: dir });
  for (let i = 0; i < raw.length; i += 501) await trace.write(raw.subarray(i, i + 501));
  await trace.publish();
  await trace.cleanup();
  assert.deepEqual(await fs.readdir(dir), ['masked']);
  assert.ok(sanitized?.startsWith(line.repeat(140) + '\nDEBUG Resumed rollout\n'));
  assert.ok(!sanitized.includes(credential));
  assert.match(logs.join('\n'), /1\/2.*example.org\/1\n.*2\/2.*example.org\/2/);
});

test('only an explicit successful visibility response permits a public attachment', async () => {
  const { readLogVisibility } = await import('../src/lib/github/logs/visibility.mjs');
  for (const [code, stdout, expected] of [
    [0, 'public\n', 'public'],
    [0, 'private', 'private'],
    [0, 'internal', 'internal'],
    [0, 'public\nextra', null],
    [1, 'public', null],
    [0, '', null],
  ]) {
    const $ = options => async () => {
      assert.equal(options.mirror, false);
      assert.equal(options.signal.aborted, false);
      return { code, stdout };
    };
    assert.equal(await readLogVisibility($, 'org', 'project'), expected);
  }
});
