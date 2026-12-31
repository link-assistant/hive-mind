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
