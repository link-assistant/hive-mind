/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIdentity, codacyFeedback } from '../src/ci-state/lib/provider.mjs';
import { summarizeCheckStates } from '../src/ci-state/lib/states.mjs';
import { findTerminalCommitCiBlocker } from '../src/ci-state/lib/pull-request-ci.mjs';
import { prepareCiCdIssue } from '../src/lib/cli/fix/ci-cd-issue.mjs';
import { diagnoseFailure } from '../src/lib/runtime/errors/diagnosis.mjs';

test('Memory check needs remediation, only a current Actions check asks for approval', async () => {
  const check = { type: 'check_run', conclusion: 'action_required', status: 'completed', ...checkIdentity({ app: { slug: 'codacy-production' }, output: { title: 'one issue' } }, 'head') };
  const approval = { ...check, provider: 'github-actions' };
  assert.deepEqual(summarizeCheckStates([check, approval]).failedChecks, [check]);
  assert.equal(summarizeCheckStates([{ ...check, provider: null }]).status, 'unknown');
  const probe = approvalChecks => findTerminalCommitCiBlocker({ approvalChecks, sha: 'head', probeActions: false });
  assert.equal((await probe([check, { ...approval, sha: 'old' }])).blocker, null);
  assert.equal((await probe([check, approval])).blocker.runs.length, 1);
  assert.deepEqual(codacyFeedback({ owner: 'linksplatform', repo: 'Memory', prNumber: 223, annotations: ['MC0001', 'private.py:20'] }), ['Read the [Codacy findings for this PR](https://app.codacy.com/api/v3/analysis/organizations/gh/linksplatform/repositories/Memory/pull-requests/223/issues).']);
});

for (const failure of ['HTTP 403', 'offline', 'truncated', 'empty'])
  test('Actions history ' + failure, async () => {
    const run = async (_, args) => {
      const endpoint = args[1];
      if (endpoint.includes('/actions/')) {
        if (failure === 'empty') return { code: 0, stdout: '[{"workflows":[]}]' };
        if (failure === 'truncated') return { code: 0, stdout: '[{"total_count":3,"workflow_runs":[]}]' };
        return { code: 1, stderr: failure };
      }
      return { code: 0, stdout: endpoint === 'repos/o/r' ? 'main' : '{"sha":"abc"}' };
    };
    const draft = await prepareCiCdIssue({ repository: { fullName: 'o/r' }, run, warn: () => {} });
    if (failure === 'empty') assert.match(draft.body, /runs found:\*\* 0/);
    else {
      assert.match(draft.body, /Actions history is (unavailable|incomplete)/);
      assert.doesNotMatch(draft.body, /runs found:\*\* 0/);
    }
  });
test('primary cause survives cleanup failure', () => {
  const report = diagnoseFailure('read', new Error('unexpected', { cause: { code: 'EACCES', stderr: 'permission denied' } }), { secondary: [new Error('remove failed')] });
  assert.match(report.message, /unexpected.*EACCES permission denied/);
  assert.match(report.secondary[0].message, /remove failed/);
});
