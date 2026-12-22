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
