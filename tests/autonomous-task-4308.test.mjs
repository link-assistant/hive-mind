/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { runAutonomousTask } from '../src/lib/cli/tasks/autonomous-task.mjs';

test('autonomous runs own only their workers even on failure', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const start = env => {
    const child = spawn('sleep', ['4'], { env, detached: true, stdio: 'ignore' });
    t.after(() => child.kill());
    return child;
  };
  const unrelated = start({});
  let exit;
  await assert.rejects(
    runAutonomousTask('claude', {}, async (_, env) => {
      assert.equal(env.GH_PROMPT_DISABLED, '1');
      assert.equal(env.DISABLE_AUTOUPDATER, '1');
      const child = start(env);
      exit = once(child, 'exit');
      await once(child, 'spawn');
      throw new Error('test failure');
    }),
    /test failure/
  );
  assert.equal((await exit)[1], 'SIGTERM');
  assert.equal(unrelated.signalCode, null);
});

test('an ignored TERM requires a confirmed forced exit and a broken cleanup logger cannot replace the task failure', { skip: process.platform !== 'linux', timeout: 7000 }, async t => {
  const messages = [];
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  let exit;
  await assert.rejects(
    runAutonomousTask(
      'opencode',
      {
        log: line => {
          if (!line.includes('cleanup')) return;
          messages.push(line);
          throw new Error('private-sink-error');
        },
      },
      async (_, env) => {
        const child = spawn('/bin/sh', ['-c', "trap '' TERM; echo ready; exec sleep 5"], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
        t.after(() => child.kill('SIGKILL'));
        exit = once(child, 'exit');
        await once(child.stdout, 'data');
        throw new Error('original failure');
      }
    ),
    /original failure/
  );
  assert.equal((await exit)[1], 'SIGKILL');
  assert.match(messages.join(' '), /1 forced exits/);
  assert.match(warnings.join(' '), /cleanup/);
  assert.doesNotMatch(warnings.join(' '), /private-sink-error/);
});

test('a reused PID loses ownership after opening its descriptor and never receives a signal', { skip: process.platform !== 'linux' }, async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const helper = fileURLToPath(new URL('../src/lib/cli/tasks/cleanup-workers.py', import.meta.url));
  await promisify(execFile)('python3', [
    '-I',
    '-c',
    `
import runpy, sys, os, signal
from unittest.mock import patch
scan = runpy.run_path(sys.argv[1])['scan']
with patch.dict(scan.__globals__, owned=lambda pid,marker: next(states)), patch.object(os,'listdir',return_value=['7777777']), patch.object(os,'pidfd_open',return_value=11), patch.object(os,'close') as close, patch.object(signal,'pidfd_send_signal') as send:
    states=iter([True,False])
    assert scan(b'marker',signal.SIGTERM)==(0,0)
    send.assert_not_called()
    close.assert_called_once_with(11)
`,
    helper,
  ]);
});

test('missing cleanup runtime preserves success and reports incomplete ownership checks', async () => {
  const messages = [];
  const path = process.env.PATH;
  try {
    const result = await runAutonomousTask('codex', { log: line => messages.push(line) }, async () => {
      process.env.PATH = '/nonexistent';
      return 42;
    });
    assert.equal(result, 42);
    assert.match(messages.join(' '), process.platform === 'linux' ? /cleanup unverified.*ENOENT/ : /cleanup unavailable without Linux procfs/);
  } finally {
    process.env.PATH = path;
  }
});
