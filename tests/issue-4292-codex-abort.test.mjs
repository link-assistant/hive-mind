/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { $ } from 'command-stream';
import { isFixtureProcessAlive } from '../experiments/issue-3785/process-liveness.mjs';
import { abortCodexCommand } from '../src/lib/agents/codex/runtime/process-exit.mjs';
import { streamWithRouterAuthenticationGuard } from '../src/lib/router/command-stream.mjs';

test('aborting the Codex consumer stops the shell and descendants in separate process groups', { skip: process.platform !== 'linux', timeout: 10_000 }, async t => {
  const fixture = `
    const { spawn } = require('node:child_process');
    const children = [false, true].map(detached => spawn(process.execPath,
      ['--max-old-space-size=32', '-e', 'setTimeout(() => {}, 8000)'],
      { detached, stdio: 'ignore' }));
    console.log(JSON.stringify(children.map(child => child.pid)));
    setTimeout(() => {}, 8000);
  `;
  const launch = $({ mirror: false });
  const command = launch`${process.execPath} --max-old-space-size=32 -e ${fixture}`;
  const stream = streamWithRouterAuthenticationGuard({ command, tool: 'codex', env: {}, cancelCommand: abortCodexCommand });
  let children = [];
  t.after(() => {
    process.stdin.pause(); // command-stream can keep the test runner's stdin open
    command.kill('SIGKILL');
    for (const pid of children.filter(pid => isFixtureProcessAlive(pid))) process.kill(pid, 'SIGKILL');
  });
  const consumerError = new Error('injected Codex consumer failure');
  await assert.rejects(
    async () => {
      let output = '';
      for await (const event of stream) {
        if (event.type !== 'stdout') continue;
        output += event.data.toString();
        if (!output.endsWith('\n')) continue;
        children = JSON.parse(output);
        assert.ok([command.pid, ...children].every(pid => isFixtureProcessAlive(pid)));
        throw consumerError;
      }
    },
    error => error === consumerError
  );
  const pids = [command.pid, ...children];
  for (let attempt = 0; attempt < 50 && pids.some(pid => isFixtureProcessAlive(pid)); attempt++) await delay(10);
  assert.deepEqual(
    pids.filter(pid => isFixtureProcessAlive(pid)),
    []
  );
});

test('capture failure cannot masquerade as a child exit or escape as an unhandled rejection', async () => {
  for (const tool of ['codex', 'gemini', 'agent', 'claude', 'qwen', 'opencode', 'agy']) {
    const cause = Object.assign(new RangeError('injected'), { code: 'ERR_STRING_TOO_LONG' });
    const command = {
      async *stream() {
        this.promise = Promise.reject(cause);
        await delay(1);
        yield { type: 'exit', code: 1 };
      },
      waitForExit: async () => ({ code: 0, signal: null }),
    };
    const events = [];
    await assert.rejects(
      async () => {
        for await (const event of streamWithRouterAuthenticationGuard({ command, tool, env: {} })) events.push(event);
      },
      error => error.code === 'COMMAND_STREAM_FAILED' && error.cause === cause && error.childExit.code === 0
    );
    assert.deepEqual(events, []);
  }
});

test('the installed capture decoder preserves the real exit through the router guard', { timeout: 10000 }, async t => {
  const { ProcessRunner } = await import('command-stream/process-runner');
  const concat = Buffer.concat;
  t.mock.method(Buffer, 'concat', function (chunks, ...rest) {
    if (chunks[0]?.toString() === 'bounded-fixture') throw Object.assign(new RangeError('injected'), { code: 'ERR_STRING_TOO_LONG' });
    return concat.call(this, chunks, ...rest);
  });
  for (const [fd, code, capture] of [
    ['stdout', 0, true],
    ['stderr', 7, true],
    ['stdout', 0, false],
  ]) {
    const command = new ProcessRunner({ mode: 'exec', file: process.execPath, args: ['-e', `process.${fd}.write('bounded-fixture');process.exitCode=${code}`] }, { capture, mirror: false, stdin: 'ignore' });
    const events = [];
    const consume = async () => {
      for await (const chunk of streamWithRouterAuthenticationGuard({ command, tool: 'codex', env: {} })) events.push(chunk.type);
    };
    if (capture) {
      await assert.rejects(consume, error => error.code === 'COMMAND_STREAM_FAILED' && error.childExit?.code === code && error.cause?.code === 'ERR_STRING_TOO_LONG');
      assert.deepEqual(events, [fd]);
      assert.equal(command.result.captureStatus[fd], 'failed');
    } else {
      await consume();
      assert.deepEqual(events, [fd, 'exit']);
    }
    assert.equal(command.result.code, code);
  }
});
