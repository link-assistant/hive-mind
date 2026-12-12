/**
 * Issue #4261, section 5 (and #3434): a failed run must not convert a
 * placeholder `[WIP]` pull request, or one it created itself, to "ready for
 * review" at run end. A PR that was ready before the run and has a real
 * title/description still returns to ready (#2312).
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensurePullRequestIsDraft, ensurePullRequestStaysDraftAfterFailure, markPullRequestCreatedByThisRun, resetWorkingSessionDrafts, restoreDeliberateDraftsAtRunEnd } from '../src/pr-draft-state.lib.mjs';

const pr = { owner: 'owner', repo: 'repo', prNumber: 7 };
const silentLog = async () => {};

const fakeGh = ({ isDraft, title = 'Fix the parser', body = 'Fixes #1' }) => {
  const state = { isDraft };
  const commands = [];
  const $ = (strings, ...values) => {
    const command = strings.reduce((out, part, i) => out + part + (i < values.length ? String(values[i]) : ''), '');
    commands.push(command);
    if (command.includes('--json isDraft,state')) return Promise.resolve({ code: 0, stdout: JSON.stringify({ isDraft: state.isDraft, state: 'OPEN' }), stderr: '' });
    if (command.includes('--json title,body')) return Promise.resolve({ code: 0, stdout: JSON.stringify({ title, body }), stderr: '' });
    if (command.startsWith('gh pr ready')) {
      state.isDraft = command.includes('--undo');
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    }
    return Promise.resolve({ code: 1, stdout: '', stderr: `unexpected: ${command}` });
  };
  return { $, state, commands };
};

test('placeholder PR created by the failed run stays a draft (the #1137 case)', async () => {
  resetWorkingSessionDrafts();
  const gh = fakeGh({ isDraft: true, title: '[WIP] Something', body: '### 🚧 Status' });
  markPullRequestCreatedByThisRun(pr);
  await ensurePullRequestStaysDraftAfterFailure({ ...pr, $: gh.$, log: silentLog, reason: 'Claude command failed with exit code 137' });
  const [result] = await restoreDeliberateDraftsAtRunEnd({ $: gh.$, log: silentLog });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'failure_new_pull_request');
  assert.equal(gh.state.isDraft, true);
  assert.ok(!gh.commands.some(c => c.startsWith('gh pr ready') && !c.includes('--undo')));
});

test('a PR that was ready before the run but still has the [WIP] placeholder stays a draft', async () => {
  resetWorkingSessionDrafts();
  const gh = fakeGh({ isDraft: false, title: '[WIP] Something' });
  await ensurePullRequestIsDraft({ ...pr, $: gh.$, log: silentLog });
  await ensurePullRequestStaysDraftAfterFailure({ ...pr, $: gh.$, log: silentLog });
  const [result] = await restoreDeliberateDraftsAtRunEnd({ $: gh.$, log: silentLog });
  assert.equal(result.reason, 'failure_placeholder');
  assert.equal(gh.state.isDraft, true);
});

test('a written PR that was ready before the failed run is ready again (#2312 unchanged)', async () => {
  resetWorkingSessionDrafts();
  const gh = fakeGh({ isDraft: false });
  await ensurePullRequestIsDraft({ ...pr, $: gh.$, log: silentLog });
  await ensurePullRequestStaysDraftAfterFailure({ ...pr, $: gh.$, log: silentLog });
  await restoreDeliberateDraftsAtRunEnd({ $: gh.$, log: silentLog });
  assert.equal(gh.state.isDraft, false);
});
