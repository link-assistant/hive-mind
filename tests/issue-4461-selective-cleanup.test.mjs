/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planDockerIsolationCleanup } from '../src/lib/cli/cleanup/index.mjs';
import { removeDockerContainer, runSystemCleanup } from '../src/lib/cli/cleanup/os.mjs';

const id = 'a'.repeat(64);
const name = '11111111-1111-4111-8111-111111111111';
const uuid = '22222222-2222-4222-8222-222222222222';
const container = { name, id, state: 'exited', status: 'Exited (0) 1 hour ago', exitCode: 0 };
const session = { sessionName: name, sessionId: uuid, exitCode: 0, status: 'executed' };
const plan = (entry = container, task = session, mode = 'succeeded') => planDockerIsolationCleanup({ containers: [entry], sessionTasks: [task], mode });
test('a session exit alone cannot authorize deleting a created or unobserved container', () => {
  for (const state of ['created', 'unknown', 'exited']) {
    const entry = { ...container, state, status: '', exitCode: null };
    assert.equal(plan(entry).remove.length, 0);
  }
  assert.equal(plan(container, { ...session, exitCode: 137 }).remove.length, 0);
  assert.equal(plan({ ...container, id: 'abc' }).remove.length, 0);
  assert.equal(plan().remove[0].command, 'docker rm -- ' + id);
});
test('only the verified exited generation can be removed, even after a successful preview', async () => {
  const item = plan().remove[0];
  for (const scenario of ['clean', 'dirty', 'changed', 'failed diff', 'signal', 'reused', 'retained', 'wrong receipt']) {
    const calls = [];
    let inspected = 0;
    const run = async (file, args) => {
      assert.equal(file, 'docker');
      assert.equal(args.at(-1), id);
      if (args[1] === 'inspect') {
        inspected++;
        const end = scenario === 'changed' && inspected > 1 ? '2026-12-02T02:00:00Z' : '2026-12-02T01:00:00Z';
        return { stdout: JSON.stringify([id, '/' + name, 'exited', 0, '2026-12-02T00:00:00Z', end, scenario === 'reused' ? name : uuid, name, 'konard/hive-mind:latest']) };
      }
      if (args[1] === 'diff') return { stdout: scenario === 'dirty' ? 'A /tmp/repo/.git/objects/abc' : '', code: scenario === 'failed diff' ? 1 : 0, signal: scenario === 'signal' ? 'SIGKILL' : null };
      calls.push(args);
      return { stdout: scenario === 'wrong receipt' ? name : id };
    };
    const protectedNames = async () => new Set(scenario === 'retained' && inspected ? [name] : []);
    assert.equal(await removeDockerContainer(item, { run, protectedNames }), scenario === 'clean', scenario);
    assert.deepEqual(calls, ['clean', 'wrong receipt'].includes(scenario) ? [['rm', '--', id]] : [], scenario);
  }
});
test('host-wide prune cannot bypass task retention through a resumed container name', async () => {
  const commands = [];
  await runSystemCleanup({
    docker: true,
    execFn: async (file, args) => {
      commands.push([file, ...args]);
      return args[0] === 'ps' ? name + '-resume-2' : '';
    },
  });
  assert.equal(
    commands.some(argv => argv.includes('prune')),
    false
  );
});
