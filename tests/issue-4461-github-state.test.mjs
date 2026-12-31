/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGitHubTerminalState } from '../src/lib/github/terminal-state.mjs';

const args = { owner: 'o', repo: 'r', prNumber: 7 };
const ok = data => ({ code: 0, stdout: JSON.stringify(data) });
const repo = ok({ full_name: 'o/r', default_branch: 'main' });
const merged = { number: 7, state: 'closed', merged: true };
test('unconfirmed pulls cannot stop the watch or authorize auto-merge', async () => {
  for (const result of [{ ...ok(merged), code: 1 }, { ...ok(merged), signal: 'SIGTERM' }, ok({ ...merged, number: 8 }), ok({ ...merged, state: 'open' }), { ...ok({ ...merged, body: 'HTTP 404' }), code: 1 }, { ...ok(merged), code: 1, signal: 'SIGKILL', stderr: 'gh: Not Found (HTTP 404)' }, ok({ number: 7, state: 'closed' }), ok({ number: 7, state: 'open', merged: false })]) {
    const queue = [repo, result];
    const state = await checkGitHubTerminalState({ ...args, commandRunner: async () => queue.shift() });
    assert.equal(state.terminal, false);
    assert.equal(state.mergeBlockers[0]?.reason, 'pull_request_unverified');
  }
});
test('unconfirmed linked issues block automatic merge while the watch continues', async () => {
  for (const issue of [ok({ state: 'open', number: 5 }), { ...ok({ state: 'open', number: 4 }), truncated: true }, { code: 1, stderr: 'timeout' }]) {
    const queue = [repo, issue];
    const state = await checkGitHubTerminalState({ ...args, prNumber: null, issueNumber: 4, commandRunner: async () => queue.shift() });
    assert.equal(state.terminal, false);
    assert.equal(state.mergeBlockers[0]?.reason, 'issue_unverified');
  }
});
test('repository and branch mismatches remain nonterminal and keep auto-merge blocked', async () => {
  const queue = [ok({ full_name: 'o/unrelated' }), ok({ name: 'wrong' })];
  const state = await checkGitHubTerminalState({ ...args, prNumber: null, targetBranchName: 'main', commandRunner: async () => queue.shift() });
  assert.equal(state.terminal, false);
  assert.deepEqual(
    state.mergeBlockers.map(item => item.reason),
    ['repository_unverified', 'branch_unverified']
  );
});
test('failure closure requires matching readback and never replays a write with a lost response', async () => {
  const { closeOnFailure } = await import('../src/lib/github/pulls/close-on-failure.mjs');
  const closed = ok({ number: 7, state: 'CLOSED' });
  for (const [write, read, verified, warning] of [
    [{ code: 0 }, closed, true, false],
    [{ code: 0 }, ok({ number: 7, state: 'OPEN' }), false, true],
    [{ code: 0 }, ok({ number: 9, state: 'CLOSED' }), false, true],
    [{ code: 0 }, { ...closed, signal: 'SIGTERM' }, false, true],
    [{ code: 0 }, ok({ number: 7, state: 'MERGED' }), false, true],
    [new Error('private details'), closed, true, true],
    [{ code: 1 }, new Error('private details'), false, true],
  ]) {
    const calls = [],
      messages = [];
    const $ =
      ({ signal }) =>
      async (strings, ...values) => {
        assert.ok(signal);
        const command = String.raw(strings, ...values);
        calls.push(command);
        const response = command.includes('pr close') ? write : read;
        if (response instanceof Error) throw response;
        return response;
      };
    assert.equal(await closeOnFailure({ ...args, $, log: (message, options) => messages.push({ message, ...options }) }), verified);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^gh pr close 7 --repo o\/r --comment Auto-closed/);
    assert.match(calls[1], /^gh pr view 7 --repo o\/r /);
    assert.equal(
      messages.some(m => m.level === 'warning'),
      warning
    );
    assert.doesNotMatch(JSON.stringify(messages), /private details/);
  }
});
