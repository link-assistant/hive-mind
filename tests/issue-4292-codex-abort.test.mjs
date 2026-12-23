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
