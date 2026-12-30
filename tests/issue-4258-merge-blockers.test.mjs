/**
 * @hive-mind-test-suite default
 *
 * Issue #4258, end to end: the real getMergeBlockers against a fake `gh`
 * replaying G-Ivan-A/mango_ba_prompts PR #520 — no checks on the HEAD commit,
 * three `workflow_dispatch` runs queued with 0 jobs, GitHub Actions disabled
 * and a non-admin token (403 on actions/permissions).
 *
 * Before the fix the `no_checks` branch saw "workflow runs exist" and returned
 * a ci_pending blocker on every check until the 24 h watch timeout.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(repoRoot, 'tests/fixtures');

const runGetMergeBlockers = ({ scenario, actions, driver = 'getMergeBlockers' }) => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gh-4258-'));
  const callLog = join(bin, 'calls.log');
  try {
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, 'issue-4258-fake-gh.mjs')}" "$@"\n`, { mode: 0o755 });
    writeFileSync(callLog, '');
    const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...base } = process.env;
    const child = spawnSync(process.execPath, [join(fixtures, 'issue-4258-merge-blockers-driver.mjs')], {
      cwd: repoRoot,
      env: { ...base, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DATA: join(repoRoot, 'dev/log/issues/4258/pulls/4259/github/mango_ba_prompts'), FAKE_GH_SCENARIO: scenario, FAKE_GH_LOG: callLog, FAKE_ACTIONS: actions, FAKE_DRIVER: driver },
      encoding: 'utf8',
      timeout: 90_000,
    });
    const output = `${child.stdout}${child.stderr}`;
    const resultLine = output.split('\n').find(line => line.startsWith('RESULT '));
    assert.ok(resultLine, `${driver} printed no result:\n${output}`);
    return { ...JSON.parse(resultLine.slice('RESULT '.length)), output, calls: readFileSync(callLog, 'utf8').split('\n').filter(Boolean) };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
};

test('mango PR #520: no checks + queued workflow_dispatch runs + Actions disabled → actions_disabled, not ci_pending', { timeout: 120_000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'disabled', actions: 'disabled' });
  assert.equal(result.ciStatus, 'no_checks');
  assert.deepEqual(
    result.blockers.map(blocker => blocker.type),
    ['actions_disabled'],
    result.output
  );
  const [blocker] = result.blockers;
  assert.equal(blocker.terminal, true);
  assert.match(blocker.message, /GitHub Actions is disabled for G-Ivan-A\/mango_ba_prompts/);
  assert.match(blocker.message, /--auto-merge is blocked/);
  assert.equal(result.outOfBandRuns.length, 3, 'the dispatch runs are reported as out-of-band');
  assert.ok(result.outOfBandRuns.every(run => run.endsWith(':workflow_dispatch:queued')));
  assert.match(result.output, /Ignoring out-of-band runs:/);
  // The 403 on actions/permissions fell back to the public pages.
  assert.ok(result.calls.includes('api repos/G-Ivan-A/mango_ba_prompts/actions/permissions'));
  assert.ok(new Set(result.pagesRequested).has('https://github.com/G-Ivan-A/mango_ba_prompts/actions'), 'the /actions page of the repository was requested');
  // The workflow files were matched against the PR (base main, same repository).
  assert.ok(result.calls.some(call => call.startsWith('api repos/G-Ivan-A/mango_ba_prompts/contents/.github/workflows')));
});

test('a pull_request run with status action_required → ci_approval_required, without probing Actions', { timeout: 120_000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'approval', actions: 'enabled' });
  assert.deepEqual(
    result.blockers.map(blocker => blocker.type),
    ['ci_approval_required'],
    result.output
  );
  assert.ok(!result.calls.some(call => call.endsWith('/actions/permissions')), 'an approval needs no Actions probe');
  assert.deepEqual(result.pagesRequested, []);
});

// /merge, the merge queue and --auto-merge wait with waitForCI: before the fix it polled
// `pending` (no checks registered) until its 30-minute (merge queue: longer) timeout.
test('waitForCI on mango PR #520 with Actions disabled stops after one poll with actions_disabled', { timeout: 120_000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'disabled', actions: 'disabled', driver: 'waitForCI' });
  assert.equal(result.status, 'actions_disabled', result.output);
  assert.equal(result.success, false);
  assert.equal(result.polls, 1);
  assert.match(result.error, /GitHub Actions is disabled for G-Ivan-A\/mango_ba_prompts/);
  assert.match(result.error, /--auto-merge is blocked/);
});

test('waitForCI: a pull_request run waiting for approval (no check run yet) stops with approval_required', { timeout: 120_000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'approval', actions: 'enabled', driver: 'waitForCI' });
  assert.equal(result.status, 'approval_required', result.output);
  assert.equal(result.polls, 1);
  assert.ok(!result.calls.some(call => call.endsWith('/actions/permissions')), 'an approval needs no Actions probe');
});

test('waitForCI: with Actions enabled and only out-of-band runs queued, it keeps waiting (bounded by its timeout)', { timeout: 120_000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'disabled', actions: 'enabled', driver: 'waitForCI' });
  assert.equal(result.status, 'timeout', result.output);
  assert.ok(result.polls > 1);
});

test('a Codacy action on the evaluated head is actionable, never a workflow approval', () => {
  const result = runGetMergeBlockers({ scenario: 'codacy', actions: 'enabled' });
  assert.equal(result.ciStatus, 'failure', result.output);
  const blocker = result.blockers.find(item => item.type === 'ci_failure');
  assert.ok(blocker, result.output);
  assert.ok(!result.calls.some(call => /actions\/runs\/\d+\/jobs/.test(call)), 'manual dispatches cannot supply PR billing evidence');
  assert.equal(blocker.checks[0].provider, 'codacy-production');
  assert.match(blocker.checks[0].title, /1 new issue/);
  assert.ok(blocker.checks[0].sha);
  assert.ok(!result.blockers.some(item => item.type === 'ci_approval_required'));
});

for (const scenario of ['codacy-stale', 'codacy-partial'])
  test(scenario + ' cannot approve, merge or launch a repair', () => {
    const result = runGetMergeBlockers({ scenario, actions: 'enabled' });
    assert.equal(result.ciStatus, 'unknown', result.output);
    assert.deepEqual(
      result.blockers.map(item => item.type),
      ['ci_pending']
    );
  });

test('a GitHub runner capacity message blocks the AI restart even when the check concluded failure', { timeout: 30000 }, () => {
  const result = runGetMergeBlockers({ scenario: 'runner', actions: 'enabled' });
  assert.deepEqual(
    result.blockers.map(row => row.type),
    ['ci_runner_capacity']
  );
  assert.ok(!result.calls.some(call => /cancel|rerun/.test(call)));
});

test('capacity detection follows the provider and revision, independent of the runner label', async () => {
  const { checkIdentity } = await import('../src/ci-state/lib/provider.mjs');
  for (const label of ['macOS arm64', 'ubuntu-latest', 'Windows x64', 'self-hosted · custom']) {
    const summary = `Due to capacity constraints, jobs targeting ${label} runners may experience longer queue times.`;
    const row = { app: { slug: 'github-actions' }, output: { summary }, head_sha: 'abc', status: 'queued' };
    assert.ok(checkIdentity(row, 'abc').runnerCapacity);
    for (const override of [{ app: { slug: 'other' } }, { output: { summary: 'Build echoed ' + summary } }, { head_sha: 'def' }, { conclusion: 'success' }]) assert.ok(!checkIdentity({ ...row, ...override }, 'abc').runnerCapacity);
  }
});

test('incomplete trigger reads cannot exhaust the no-runs grace period, even with green external checks', () => {
  for (const scenario of ['missing-workflow', 'missing-workflow-success']) {
    const result = runGetMergeBlockers({ scenario, actions: 'enabled' });
    assert.equal(result.blockers[0]?.type, 'ci_pending', result.output);
    assert.match(result.blockers[0].message, /Cannot verify workflow triggers/);
  }
});

test('a green external check cannot override the conclusion of a PR workflow', () => {
  for (const [conclusion, blocker] of [
    ['failure', 'ci_failure'],
    ['', 'ci_pending'],
    ['success', undefined],
  ]) {
    const result = runGetMergeBlockers({ scenario: 'workflow-result-' + conclusion, actions: 'enabled' });
    assert.equal(result.ciStatus, 'success');
    assert.equal(result.blockers[0]?.type, blocker, result.output);
  }
});
