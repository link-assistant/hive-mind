/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackDraftWorkspace, ensurePullRequestIsDraft, ensurePullRequestIsReady, ensurePullRequestStaysDraftAfterFailure, resetWorkingSessionDrafts, restoreDeliberateDraftsAtRunEnd } from '../src/lib/github/pulls/pr-draft-state.mjs';
import { recordSessionOutcome, resetSessionProgress } from '../src/lib/sessions/progress.mjs';

const head = 'a'.repeat(40);
function fixture(t) {
  resetWorkingSessionDrafts();
  resetSessionProgress();
  t.after(() => {
    resetWorkingSessionDrafts();
    resetSessionProgress();
  });
  const state = { isDraft: false, state: 'OPEN', title: 'Implement parser', body: 'Real changes', headRefOid: head };
  const logs = [];
  let conversions = 0;
  const $ = (strings, ...values) => {
    if (!Array.isArray(strings)) return $;
    const command = String.raw(strings, ...values);
    const ok = stdout => ({ code: 0, stdout });
    if (command.startsWith('gh pr view')) return ok(JSON.stringify(state));
    if (command.startsWith('gh pr ready')) {
      state.isDraft = command.includes('--undo');
      if (!state.isDraft) conversions++;
      return ok('');
    }
    if (command.startsWith('git status')) return ok(state.changes || '');
    if (command.startsWith('git rev-parse')) return ok(state.local || head);
    if (command.startsWith('git ls-files')) return ok('');
    throw new Error('Unexpected command ' + command);
  };
  const args = { owner: 'org', repo: 'repo', prNumber: 7, $, tempDir: '/unused', log: async line => logs.push(line) };
  trackDraftWorkspace(args);
  return { state, args, logs, conversions: () => conversions };
}
for (const [name, fields, expected] of [
  ['unchanged ready PR', {}, true],
  ['placeholder title', { title: '[WIP] Implement parser' }, false],
  ['placeholder body', { body: '### 🚧 Status' }, false],
  ['unreadable metadata', { body: undefined }, false],
  ['new remote commit', { headRefOid: 'b'.repeat(40) }, false],
  ['unpublished recovery commit', { local: 'b'.repeat(40) }, false],
  ['uncommitted file', { changes: '?? source.js' }, false],
])
  test('run end after failure — ' + name, async t => {
    const { state, args, logs, conversions } = fixture(t);
    await ensurePullRequestIsDraft(args);
    Object.assign(state, fields);
    await ensurePullRequestStaysDraftAfterFailure(args);
    await ensurePullRequestIsReady(args);
    assert.equal(conversions(), 0);
    const [result] = await restoreDeliberateDraftsAtRunEnd(args);
    assert.equal(!state.isDraft, expected);
    assert.equal(conversions(), Number(expected));
    if (name.startsWith('placeholder')) assert.equal(result.reason, 'placeholder_pr');
    if (!expected) assert.ok(logs.some(line => line.includes('stays a draft')));
  });
for (const repeated of [false, true])
  test('in-run readiness defers ' + (repeated ? 'a repeated outcome' : 'uncommitted work'), async t => {
    const { state, args, conversions } = fixture(t);
    await ensurePullRequestIsDraft(args);
    if (repeated) {
      recordSessionOutcome({ head });
      recordSessionOutcome({ head });
    } else state.changes = ' M parser.js';
    for (const force of [false, true]) {
      const result = await ensurePullRequestIsReady({ ...args, force, tempDir: '/unused' });
      assert.equal(result.reason, repeated ? 'repeated_session' : 'workspace_dirty');
    }
    assert.equal(conversions(), 0);
  });
