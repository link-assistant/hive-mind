/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dockerLaunchGate } from '../src/lib/docker/isolation/gate-control.mjs';
import { buildDockerStartGatedCommand, buildDockerStartGatePath } from '../src/lib/docker/isolation/start-gate.mjs';

const token = 'a'.repeat(32);
const id = 'b'.repeat(64);
const options = { launchResult: () => undefined, mark: () => {} };
const exec = promisify(execFile);

test('verify the registered container and start setup before detached output', async () => {
  let polls = 0;
  const events = [];
  const gate = dockerLaunchGate({
    sessionId: 'job',
    token,
    delay: async () => {},
    run: async args => {
      if (args[0] === 'inspect') {
        assert.match(args.at(-2), /HIVE_SETUP_ID=/);
        return id + (polls++ ? ' running owned' : ' created owned');
      }
      assert.equal(args[1], id);
      assert.equal(args[2], 'test');
    },
  });
  assert.equal(await gate.ready({ ...options, mark: stage => events.push(stage) }), id);
  assert.deepEqual(events, ['container-observed']);
  assert.equal(await gate.release({ ...options, stopPending: () => true }), false);
  assert.equal(await gate.release({ ...options, signal: AbortSignal.abort() }), false);
});
test('same name without matching identity, unknown state and expired wrappers block setup', async () => {
  for (const state of [id + ' running', null, id + ' exited owned']) {
    let at = 0;
    const gate = dockerLaunchGate({
      sessionId: 'job',
      token,
      now: () => at,
      delay: async () => {
        at += 150001;
      },
      run: async args => {
        assert.equal(args[0], 'inspect');
        return state;
      },
    });
    await assert.rejects(gate.ready(options), /identity|Timed out|exited/);
    assert.equal(gate.id, state?.includes('exited') ? id : undefined);
  }
});
test('one release despite lost acknowledgement, with an actual shell wrapper', { timeout: 5000 }, async t => {
  const sessionId = randomUUID();
  const path = buildDockerStartGatePath(sessionId) + '.' + token;
  const output = path + '.out';
  const command = buildDockerStartGatedCommand("sh -c 'echo began >> " + output + "'", sessionId, { token, failClosed: true });
  const child = spawn('sh', ['-c', command]);
  const done = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    for (const suffix of ['', '.out', '.ready', '.accepted']) await rm(path + suffix, { force: true });
  });
  let releases = 0;
  const gate = dockerLaunchGate({
    sessionId,
    token,
    run: async ([op, target, action, ...args]) => {
      if (op === 'inspect') return id + ' running owned';
      if (op === 'cp') return access(target.slice(id.length + 1));
      assert.equal(target, id);
      await exec(action, args);
      if (action === 'ln') {
        releases++;
        throw new Error('ack lost');
      }
    },
  });
  await gate.ready(options);
  await assert.rejects(access(output), { code: 'ENOENT' });
  assert.equal(await gate.release(options), true);
  assert.deepEqual(await done, [0, null]);
  assert.equal(releases, 1);
  await access(output);
});
test('unknown post-release state cannot cause a second launch or removal', async () => {
  let releases = 0;
  const gate = dockerLaunchGate({
    sessionId: 'job',
    token,
    delay: async () => {},
    run: async args => {
      if (args[0] === 'inspect') return id + ' running owned';
      if (args[2] === 'test') return '';
      if (args[2] === 'ln') releases++;
      throw new Error('daemon unavailable');
    },
  });
  await gate.ready(options);
  assert.equal(await gate.release(options), null);
  assert.equal(releases, 1);
});
