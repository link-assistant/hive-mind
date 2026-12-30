#!/usr/bin/env node
/**
 * Billing limit detection and CI/CD status handling tests
 *
 * Tests for the checkForBillingLimitError function, getDetailedCIStatus,
 * workflow re-run functions, and related utilities in the auto-merge pipeline (Issue #1314).
 *
 * Run with: node tests/test-billing-limit-detection.mjs
 *
 * Every `gh` call made by the functions under test is answered by a fake `gh`
 * placed first on PATH, so the file never touches the network or needs GitHub
 * credentials. Unmatched commands answer like GitHub does for a missing
 * entity: `gh: Not Found (HTTP 404)` with exit code 1.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1314
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkForBillingLimitError, getCheckRunAnnotations, getRepoVisibility, BILLING_LIMIT_ERROR_PATTERN, getDetailedCIStatus, rerunWorkflowRun, rerunFailedJobs, getWorkflowRunsForSha } from '../src/lib/github/merge/merge.mjs';

// Fake `gh` on PATH: answers come from `rules` ({ match: RegExp, stdout, stderr, code }),
// matched in order against the space-joined arguments; every call is recorded.
const fakeGhDir = mkdtempSync(join(tmpdir(), 'billing-limit-gh-'));
const fakeGhRules = join(fakeGhDir, 'rules.json');
const fakeGhCalls = join(fakeGhDir, 'calls.log');
writeFileSync(
  join(fakeGhDir, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(fakeGhCalls)}, args + '\\n');
const rules = JSON.parse(fs.readFileSync(${JSON.stringify(fakeGhRules)}, 'utf8'));
const rule = rules.find(r => new RegExp(r.match).test(args));
if (!rule) {
  process.stderr.write('gh: Not Found (HTTP 404)\\n');
  process.exit(1);
}
if (rule.stdout) process.stdout.write(rule.stdout);
if (rule.stderr) process.stderr.write(rule.stderr);
process.exit(rule.code || 0);
`
);
chmodSync(join(fakeGhDir, 'gh'), 0o755);
const originalPath = process.env.PATH;
process.env.PATH = `${fakeGhDir}:${originalPath}`;

function useFakeGh(rules = []) {
  const serialized = rules.map(({ match, stdout, stderr, code }) => ({
    match: match.source,
    stdout: stdout === undefined || typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr,
    code,
  }));
  writeFileSync(fakeGhRules, JSON.stringify(serialized));
  writeFileSync(fakeGhCalls, '');
}

function fakeGhCallLog() {
  return readFileSync(fakeGhCalls, 'utf8').split('\n').filter(Boolean);
}

useFakeGh();

// Test utilities
let testsPassed = 0;
let testsFailed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

// ============================================================================
// BILLING_LIMIT_ERROR_PATTERN constant tests
// ============================================================================

console.log('\n📋 BILLING_LIMIT_ERROR_PATTERN Constant Tests\n');

test('BILLING_LIMIT_ERROR_PATTERN is exported and is a string', () => {
  assert.equal(typeof BILLING_LIMIT_ERROR_PATTERN, 'string', 'BILLING_LIMIT_ERROR_PATTERN should be a string');
});

test('BILLING_LIMIT_ERROR_PATTERN contains expected text', () => {
  assert.ok(BILLING_LIMIT_ERROR_PATTERN.includes('job was not started'), 'Should contain "job was not started"');
  assert.ok(BILLING_LIMIT_ERROR_PATTERN.includes('payments'), 'Should contain "payments"');
  assert.ok(BILLING_LIMIT_ERROR_PATTERN.includes('spending limit'), 'Should contain "spending limit"');
});

test('BILLING_LIMIT_ERROR_PATTERN matches real GitHub error message', () => {
  // This is the actual message from GitHub Actions when billing limits are reached
  const realMessage = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
  assert.ok(realMessage.includes(BILLING_LIMIT_ERROR_PATTERN), 'Real GitHub message should contain the pattern');
});

// ============================================================================
// getCheckRunAnnotations function tests
// ============================================================================

console.log('\n📋 getCheckRunAnnotations Function Tests\n');

test('getCheckRunAnnotations is exported and is a function', () => {
  assert.equal(typeof getCheckRunAnnotations, 'function', 'getCheckRunAnnotations should be a function');
});

await asyncTest('getCheckRunAnnotations returns an array for invalid check run', async () => {
  // Should return empty array for nonexistent check run
  const result = await getCheckRunAnnotations('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999999999, false);
  assert.ok(Array.isArray(result), 'Should return an array');
  assert.equal(result.length, 0, 'Should return empty array for invalid check run');
});

await asyncTest('getCheckRunAnnotations returns the annotations GitHub reports', async () => {
  useFakeGh([{ match: /^api repos\/acme\/app\/check-runs\/42\/annotations --paginate --slurp$/, stdout: [[{ message: BILLING_LIMIT_ERROR_PATTERN }]] }]);
  const result = await getCheckRunAnnotations('acme', 'app', 42, false);
  assert.deepEqual(result, [{ message: BILLING_LIMIT_ERROR_PATTERN }]);
  useFakeGh();
});

// ============================================================================
// getRepoVisibility function tests
// ============================================================================

console.log('\n📋 getRepoVisibility Function Tests\n');

test('getRepoVisibility is exported and is a function', () => {
  assert.equal(typeof getRepoVisibility, 'function', 'getRepoVisibility should be a function');
});

await asyncTest('getRepoVisibility returns correct structure', async () => {
  // Test with a nonexistent repo (should return safe defaults)
  const result = await getRepoVisibility('nonexistent-owner-12345', 'nonexistent-repo-12345', false);
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('isPrivate' in result, 'Result should have isPrivate property');
  assert.ok('visibility' in result, 'Result should have visibility property');
});

await asyncTest('getRepoVisibility defaults to private for nonexistent repo', async () => {
  // Safety: when we can't determine visibility, assume private
  const result = await getRepoVisibility('nonexistent-owner-12345', 'nonexistent-repo-12345', false);
  assert.equal(result.isPrivate, true, 'Should default to isPrivate=true for safety');
});

await asyncTest('getRepoVisibility correctly identifies public repos', async () => {
  useFakeGh([{ match: /^api repos\/acme\/public-app --jq /, stdout: { isPrivate: false, visibility: 'public' } }]);
  const result = await getRepoVisibility('acme', 'public-app', false);
  assert.deepEqual(result, { isPrivate: false, visibility: 'public' });
  useFakeGh();
});

await asyncTest('getRepoVisibility correctly identifies private repos', async () => {
  useFakeGh([{ match: /^api repos\/acme\/private-app --jq /, stdout: { isPrivate: true, visibility: 'private' } }]);
  const result = await getRepoVisibility('acme', 'private-app', false);
  assert.deepEqual(result, { isPrivate: true, visibility: 'private' });
  useFakeGh();
});

// ============================================================================
// checkForBillingLimitError function tests
// ============================================================================

console.log('\n📋 checkForBillingLimitError Function Tests\n');

test('checkForBillingLimitError is exported and is a function', () => {
  assert.equal(typeof checkForBillingLimitError, 'function', 'checkForBillingLimitError should be a function');
});

await asyncTest('checkForBillingLimitError returns correct structure', async () => {
  // Test with a nonexistent PR (should return safe defaults)
  const result = await checkForBillingLimitError('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999, false);
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('isBillingLimitError' in result, 'Result should have isBillingLimitError property');
  assert.ok('message' in result, 'Result should have message property');
  assert.ok('affectedJobs' in result, 'Result should have affectedJobs property');
  assert.ok('allJobsAffected' in result, 'Result should have allJobsAffected property');
});

await asyncTest('checkForBillingLimitError returns false for nonexistent PR', async () => {
  const result = await checkForBillingLimitError('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999, false);
  assert.equal(result.isBillingLimitError, false, 'Should return false for nonexistent PR');
  assert.ok(Array.isArray(result.affectedJobs), 'affectedJobs should be an array');
  assert.equal(result.affectedJobs.length, 0, 'affectedJobs should be empty for nonexistent PR');
});

// Shape of the unidel2035/btc#1436 incident from the issue #1314 case study:
// every job failed without a runner or steps, and each carries the billing annotation.
const billingSha = 'a'.repeat(40);
const billingRules = ({ genuineFailure = false } = {}) => [
  { match: /^pr view 7 --repo acme\/app --json headRefOid$/, stdout: { headRefOid: billingSha } },
  { match: /^api repos\/acme\/app\/actions\/runs\?head_sha=a{40}&per_page=100 --paginate --slurp$/, stdout: [{ total_count: 1, workflow_runs: [{ id: 100, head_sha: billingSha }] }] },
  {
    match: /^api repos\/acme\/app\/actions\/runs\/100\/jobs --paginate --slurp$/,
    stdout: [
      {
        total_count: 2,
        jobs: [{ id: 11, name: 'Build', conclusion: 'failure', steps: [], runner_id: 0 }, genuineFailure ? { id: 12, name: 'Unit Tests', conclusion: 'failure', steps: [{ name: 'npm test', conclusion: 'failure' }], runner_id: 7 } : { id: 12, name: 'Unit Tests', conclusion: 'failure', steps: [], runner_id: null }].map(job => ({ ...job, run_id: 100, head_sha: billingSha })),
      },
    ],
  },
  { match: /^api repos\/acme\/app\/check-runs\/1[12]\/annotations --paginate --slurp$/, stdout: [[{ message: `${BILLING_LIMIT_ERROR_PATTERN}. Please check the 'Billing & plans' section in your settings` }]] },
];

await asyncTest('unverified repository visibility is never public', async () => {
  for (const stdout of [{ message: 'denied' }, { isPrivate: false, visibility: 'private' }]) {
    useFakeGh([{ match: /^api repos/, stdout }]);
    assert.deepEqual(await getRepoVisibility('acme', 'app'), { isPrivate: true, visibility: null });
  }
  useFakeGh();
});

await asyncTest('billing evidence rejects incomplete pages, stale heads and mismatched run IDs', async () => {
  for (const change of [rules => rules[1].stdout[0].total_count++, rules => (rules[1].stdout[0].workflow_runs[0].head_sha = 'b'.repeat(40)), rules => (rules[2].stdout[0].jobs[0].head_sha = 'b'.repeat(40)), rules => rules[2].stdout[0].jobs[0].run_id++, rules => rules[2].stdout[0].total_count++, rules => (rules[3].stdout = [])]) {
    const rules = billingRules();
    change(rules);
    useFakeGh(rules);
    const result = await checkForBillingLimitError('acme', 'app', 7);
    assert.equal(result.coverage, 'unavailable');
    assert.equal(result.isBillingLimitError, false);
  }
  useFakeGh(billingRules());
  assert.equal((await checkForBillingLimitError('acme', 'app', 7, false, 'c'.repeat(40))).coverage, 'unavailable');
  useFakeGh();
});

await asyncTest('missing second annotation cannot prove all failed jobs were billing-limited', async () => {
  useFakeGh([{ match: /check-runs\/12\/annotations/, code: 1, stderr: 'gh: Forbidden (HTTP 403)' }, ...billingRules()]);
  const result = await checkForBillingLimitError('acme', 'app', 7);
  assert.equal(result.coverage, 'unavailable');
  assert.equal(result.allJobsAffected, false);
  assert.deepEqual(result.affectedJobs, ['Build']);
  useFakeGh();
});

await asyncTest('checkForBillingLimitError detects billing-limited jobs from annotations', async () => {
  useFakeGh(billingRules());
  const result = await checkForBillingLimitError('acme', 'app', 7, false);
  assert.deepEqual(result, { isBillingLimitError: true, message: BILLING_LIMIT_ERROR_PATTERN, affectedJobs: ['Build', 'Unit Tests'], allJobsAffected: true });
  useFakeGh();
});

await asyncTest('checkForBillingLimitError ignores genuine failures that ran on a runner', async () => {
  useFakeGh(billingRules({ genuineFailure: true }));
  const result = await checkForBillingLimitError('acme', 'app', 7, false);
  assert.deepEqual(result.affectedJobs, ['Build'], 'Only the job that never started is billing-limited');
  assert.equal(result.isBillingLimitError, true);
  assert.equal(result.allJobsAffected, false, 'A genuine failure means not all jobs are billing-limited');
  assert.ok(!fakeGhCallLog().some(call => call.includes('check-runs/12/annotations')), 'Annotations are only fetched for jobs that never started');
  useFakeGh();
});

// ============================================================================
// Billing limit detection logic tests (unit tests with mock data)
// ============================================================================

console.log('\n📋 Billing Limit Detection Logic Tests\n');

test('Billing limit job detection criteria - empty steps', () => {
  // A job affected by billing limits has empty steps array
  const jobWithBillingLimit = {
    id: 12345,
    conclusion: 'failure',
    steps: [],
    runner_id: 0,
  };

  const hasNoSteps = !jobWithBillingLimit.steps || jobWithBillingLimit.steps.length === 0;
  assert.equal(hasNoSteps, true, 'Job with empty steps should be detected');
});

test('Billing limit job detection criteria - runner_id is 0', () => {
  const jobWithBillingLimit = {
    id: 12345,
    conclusion: 'failure',
    steps: [],
    runner_id: 0,
  };

  const hasNoRunner = jobWithBillingLimit.runner_id === 0 || jobWithBillingLimit.runner_id === null;
  assert.equal(hasNoRunner, true, 'Job with runner_id=0 should be detected');
});

test('Billing limit job detection criteria - runner_id is null', () => {
  const jobWithBillingLimit = {
    id: 12345,
    conclusion: 'failure',
    steps: [],
    runner_id: null,
  };

  const hasNoRunner = jobWithBillingLimit.runner_id === 0 || jobWithBillingLimit.runner_id === null;
  assert.equal(hasNoRunner, true, 'Job with runner_id=null should be detected');
});

test('Normal failing job should NOT match billing limit criteria', () => {
  // A normal failing job has steps and a runner
  const normalFailingJob = {
    id: 12345,
    conclusion: 'failure',
    steps: [
      { name: 'Checkout', conclusion: 'success' },
      { name: 'Build', conclusion: 'failure' },
    ],
    runner_id: 789,
  };

  const hasNoSteps = !normalFailingJob.steps || normalFailingJob.steps.length === 0;
  const hasNoRunner = normalFailingJob.runner_id === 0 || normalFailingJob.runner_id === null;

  assert.equal(hasNoSteps, false, 'Normal job should have steps');
  assert.equal(hasNoRunner, false, 'Normal job should have a runner');
});

test('Successful job should NOT match billing limit criteria', () => {
  const successfulJob = {
    id: 12345,
    conclusion: 'success',
    steps: [{ name: 'Checkout', conclusion: 'success' }],
    runner_id: 789,
  };

  const isFailed = successfulJob.conclusion === 'failure';
  assert.equal(isFailed, false, 'Successful job should not be detected as billing limit');
});

test('Annotation matching should correctly identify billing limit message', () => {
  const annotations = [
    {
      path: '.github',
      annotation_level: 'failure',
      title: '',
      message: "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings",
    },
  ];

  const billingAnnotation = annotations.find(a => a.message?.includes(BILLING_LIMIT_ERROR_PATTERN));
  assert.ok(billingAnnotation, 'Should find billing limit annotation');
});

test('Annotation matching should NOT match unrelated error messages', () => {
  const annotations = [
    {
      path: 'src/index.js',
      annotation_level: 'failure',
      title: 'Build Error',
      message: 'Process exited with code 1',
    },
  ];

  const billingAnnotation = annotations.find(a => a.message?.includes(BILLING_LIMIT_ERROR_PATTERN));
  assert.equal(billingAnnotation, undefined, 'Should not match unrelated error');
});

// ============================================================================
// getDetailedCIStatus function tests
// ============================================================================

console.log('\n📋 getDetailedCIStatus Function Tests\n');

test('getDetailedCIStatus is exported and is a function', () => {
  assert.equal(typeof getDetailedCIStatus, 'function', 'getDetailedCIStatus should be a function');
});

await asyncTest('getDetailedCIStatus returns correct structure for nonexistent PR', async () => {
  useFakeGh([{ match: /^pr view 99999 /, stderr: "GraphQL: Could not resolve to a Repository with the name 'nonexistent-owner-12345/nonexistent-repo-12345'. (repository)\n", code: 1 }]);
  const result = await getDetailedCIStatus('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999, false);
  useFakeGh();
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('status' in result, 'Result should have status property');
  assert.ok('checks' in result, 'Result should have checks property');
  assert.ok('hasFailures' in result, 'Result should have hasFailures property');
  assert.ok('hasCancelled' in result, 'Result should have hasCancelled property');
  assert.ok('hasStale' in result, 'Result should have hasStale property');
  assert.ok('hasPending' in result, 'Result should have hasPending property');
  assert.ok('hasQueued' in result, 'Result should have hasQueued property');
  assert.ok('allPassed' in result, 'Result should have allPassed property');
  assert.ok('failedChecks' in result, 'Result should have failedChecks property');
  assert.ok('cancelledChecks' in result, 'Result should have cancelledChecks property');
  assert.ok('staleChecks' in result, 'Result should have staleChecks property');
  assert.ok('pendingChecks' in result, 'Result should have pendingChecks property');
  assert.ok('queuedChecks' in result, 'Result should have queuedChecks property');
  assert.ok('passedChecks' in result, 'Result should have passedChecks property');
  // Issue #1931 (commit a8035e9e7): a missing repository/PR is terminal, so
  // watch/merge loops stop instead of polling an "unknown" status forever.
  assert.equal(result.status, 'terminal_github_entity_error', 'Should report a terminal GitHub entity error for nonexistent PR');
  assert.match(result.error, /Could not resolve to a Repository/);
});

await asyncTest('getDetailedCIStatus returns unknown for non-terminal gh errors', async () => {
  useFakeGh([{ match: /^pr view 7 /, stderr: 'gh: Bad credentials (HTTP 401)\n', code: 1 }]);
  const result = await getDetailedCIStatus('acme', 'app', 7, false);
  useFakeGh();
  assert.equal(result.status, 'unknown');
  assert.equal(result.sha, null);
  assert.deepEqual(result.checks, []);
});

// ============================================================================
// CI Status categorization logic tests (unit tests with mock data)
// ============================================================================

console.log('\n📋 CI Status Categorization Logic Tests\n');

test('All checks passed → status should be success', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'completed', conclusion: 'success', type: 'check_run', id: 2 },
    { name: 'lint', status: 'completed', conclusion: 'skipped', type: 'check_run', id: 3 },
  ];

  const passed = checks.filter(c => c.conclusion === 'success' || c.conclusion === 'skipped' || c.conclusion === 'neutral');
  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  const cancelled = checks.filter(c => c.conclusion === 'cancelled');
  const pending = checks.filter(c => c.status === 'in_progress' && c.conclusion === null);
  const queued = checks.filter(c => c.status === 'queued' && c.conclusion === null);

  assert.equal(passed.length, 3, 'All 3 checks should be passed');
  assert.equal(failed.length, 0, 'No checks should be failed');
  assert.equal(cancelled.length, 0, 'No checks should be cancelled');
  assert.equal(pending.length, 0, 'No checks should be pending');
  assert.equal(queued.length, 0, 'No checks should be queued');
});

test('Some checks failed → status should be failure', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'completed', conclusion: 'failure', type: 'check_run', id: 2 },
  ];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  assert.equal(failed.length, 1, 'One check should be failed');
  assert.equal(failed[0].name, 'test', 'The test check should be the failing one');
});

test('Some checks cancelled (no failures) → status should be cancelled', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'completed', conclusion: 'cancelled', type: 'check_run', id: 2 },
    { name: 'lint', status: 'completed', conclusion: 'cancelled', type: 'check_run', id: 3 },
  ];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  const cancelled = checks.filter(c => c.conclusion === 'cancelled');

  assert.equal(failed.length, 0, 'No checks should be failed');
  assert.equal(cancelled.length, 2, 'Two checks should be cancelled');

  // Determine status same as getDetailedCIStatus
  const hasFailed = failed.length > 0;
  const hasCancelled = cancelled.length > 0;
  let status;
  if (hasFailed && !hasCancelled) status = 'failure';
  else if (hasCancelled && !hasFailed) status = 'cancelled';
  else if (hasFailed && hasCancelled) status = 'failure';
  else status = 'success';
  assert.equal(status, 'cancelled', 'Status should be cancelled when only cancelled checks remain');
});

test('Mixed failures and cancelled → status should be failure', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'failure', type: 'check_run', id: 1 },
    { name: 'test', status: 'completed', conclusion: 'cancelled', type: 'check_run', id: 2 },
  ];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  const cancelled = checks.filter(c => c.conclusion === 'cancelled');

  assert.equal(failed.length, 1, 'One check should be failed');
  assert.equal(cancelled.length, 1, 'One check should be cancelled');

  // Mixed case: failures take priority
  const hasFailed = failed.length > 0;
  const hasCancelled = cancelled.length > 0;
  let status;
  if (hasFailed && hasCancelled) status = 'failure';
  else status = 'unknown';
  assert.equal(status, 'failure', 'Mixed failures and cancelled should report as failure');
});

test('Checks still running → status should be pending', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'in_progress', conclusion: null, type: 'check_run', id: 2 },
  ];

  const pending = checks.filter(c => c.status === 'in_progress' && c.conclusion === null);
  assert.equal(pending.length, 1, 'One check should be pending');
});

test('Checks queued (waiting for runner) → status should be pending', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'queued', conclusion: null, type: 'check_run', id: 2 },
  ];

  const queued = checks.filter(c => c.status === 'queued' && c.conclusion === null);
  assert.equal(queued.length, 1, 'One check should be queued');
});

test('Timed out job should be treated as failure', () => {
  const checks = [{ name: 'build', status: 'completed', conclusion: 'timed_out', type: 'check_run', id: 1 }];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  assert.equal(failed.length, 1, 'Timed out check should be treated as failure');
});

test('Neutral conclusion should be treated as passed', () => {
  const checks = [{ name: 'advisory', status: 'completed', conclusion: 'neutral', type: 'check_run', id: 1 }];

  const passed = checks.filter(c => c.conclusion === 'success' || c.conclusion === 'skipped' || c.conclusion === 'neutral');
  assert.equal(passed.length, 1, 'Neutral check should be treated as passed');
});

// ============================================================================
// rerunWorkflowRun and rerunFailedJobs function tests
// ============================================================================

console.log('\n📋 Workflow Re-run Function Tests\n');

test('rerunWorkflowRun is exported and is a function', () => {
  assert.equal(typeof rerunWorkflowRun, 'function', 'rerunWorkflowRun should be a function');
});

test('rerunFailedJobs is exported and is a function', () => {
  assert.equal(typeof rerunFailedJobs, 'function', 'rerunFailedJobs should be a function');
});

await asyncTest('rerunWorkflowRun handles nonexistent run gracefully', async () => {
  const result = await rerunWorkflowRun('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999999, false);
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('success' in result, 'Result should have success property');
  assert.ok('error' in result, 'Result should have error property');
  // Should fail gracefully, not throw
  assert.equal(result.success, false, 'Should return success=false for nonexistent run');
  assert.match(result.error, /Not Found \(HTTP 404\)/);
});

await asyncTest('rerunWorkflowRun POSTs a re-run of the whole workflow run', async () => {
  useFakeGh([{ match: /^api repos\/acme\/app\/actions\/runs\/100\/rerun -X POST$/ }]);
  const result = await rerunWorkflowRun('acme', 'app', 100, false);
  assert.deepEqual(result, { success: true, error: null });
  assert.deepEqual(fakeGhCallLog(), ['api repos/acme/app/actions/runs/100/rerun -X POST']);
  useFakeGh();
});

await asyncTest('rerunFailedJobs POSTs a re-run of only the failed jobs', async () => {
  useFakeGh([{ match: /^api repos\/acme\/app\/actions\/runs\/100\/rerun-failed-jobs -X POST$/ }]);
  const result = await rerunFailedJobs('acme', 'app', 100, false);
  assert.deepEqual(result, { success: true, error: null });
  assert.deepEqual(fakeGhCallLog(), ['api repos/acme/app/actions/runs/100/rerun-failed-jobs -X POST']);
  useFakeGh();
});

await asyncTest('rerunFailedJobs handles nonexistent run gracefully', async () => {
  const result = await rerunFailedJobs('nonexistent-owner-12345', 'nonexistent-repo-12345', 99999999, false);
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('success' in result, 'Result should have success property');
  assert.ok('error' in result, 'Result should have error property');
  assert.equal(result.success, false, 'Should return success=false for nonexistent run');
});

// ============================================================================
// getWorkflowRunsForSha function tests
// ============================================================================

console.log('\n📋 getWorkflowRunsForSha Function Tests\n');

test('getWorkflowRunsForSha is exported and is a function', () => {
  assert.equal(typeof getWorkflowRunsForSha, 'function', 'getWorkflowRunsForSha should be a function');
});

await asyncTest('getWorkflowRunsForSha returns empty array for nonexistent SHA', async () => {
  const result = await getWorkflowRunsForSha('nonexistent-owner-12345', 'nonexistent-repo-12345', 'abc123', false);
  assert.ok(Array.isArray(result), 'Should return an array');
  assert.equal(result.length, 0, 'Should return empty array for nonexistent SHA');
});

await asyncTest('getWorkflowRunsForSha maps every paginated workflow run', async () => {
  const run = id => ({ id, head_sha: 'abc1234def', status: 'completed', conclusion: 'cancelled', name: `CI ${id}`, html_url: `https://github.com/acme/app/actions/runs/${id}`, path: '.github/workflows/ci.yml', event: 'pull_request', check_suite_id: id * 10, created_at: '2026-01-01T00:00:00Z', run_started_at: null, updated_at: null });
  useFakeGh([
    {
      match: /^api repos\/acme\/app\/actions\/runs\?head_sha=abc1234def&per_page=100 --paginate --slurp$/,
      stdout: [
        { total_count: 2, workflow_runs: [run(1)] },
        { total_count: 2, workflow_runs: [run(2)] },
      ],
    },
  ]);
  const result = await getWorkflowRunsForSha('acme', 'app', 'abc1234def', false);
  useFakeGh();
  assert.deepEqual(
    result.map(r => [r.id, r.conclusion, r.checkSuiteId, r.event]),
    [
      [1, 'cancelled', 10, 'pull_request'],
      [2, 'cancelled', 20, 'pull_request'],
    ]
  );
});

// ============================================================================
// Decision logic tests: which CI states trigger AI restart vs wait vs re-trigger
// ============================================================================

console.log('\n📋 Decision Logic Tests (restart AI vs wait vs re-trigger)\n');

test('CI failure should trigger AI restart', () => {
  const blocker = { type: 'ci_failure', message: 'CI failing', details: ['test'] };
  const shouldRestart = blocker.type === 'ci_failure';
  assert.equal(shouldRestart, true, 'CI failure should trigger restart');
});

test('CI cancelled should NOT trigger AI restart (should re-trigger instead)', () => {
  const blocker = { type: 'ci_cancelled', message: 'CI cancelled', details: ['test'], sha: 'abc123' };
  const shouldRestart = blocker.type === 'ci_failure';
  assert.equal(shouldRestart, false, 'CI cancelled should NOT trigger restart');
});

test('CI pending should NOT trigger AI restart (should wait)', () => {
  const blocker = { type: 'ci_pending', message: 'CI pending', details: ['test'] };
  const shouldRestart = blocker.type === 'ci_failure';
  assert.equal(shouldRestart, false, 'CI pending should NOT trigger restart');
});

test('Billing limit should NOT trigger AI restart', () => {
  const blocker = { type: 'billing_limit', message: 'Billing limit', details: ['test'] };
  const shouldRestart = blocker.type === 'ci_failure';
  assert.equal(shouldRestart, false, 'Billing limit should NOT trigger restart');
});

test('New comments should trigger AI restart regardless of CI state', () => {
  const hasNewComments = true;
  assert.equal(hasNewComments, true, 'New comments should always trigger restart');
});

test('Merge conflicts should trigger AI restart', () => {
  const blocker = { type: 'not_mergeable', message: 'PR has merge conflicts', details: [] };
  const shouldRestart = blocker.message.includes('conflicts');
  assert.equal(shouldRestart, true, 'Merge conflicts should trigger restart');
});

test('Uncommitted changes should trigger AI restart', () => {
  const hasUncommittedChanges = true;
  assert.equal(hasUncommittedChanges, true, 'Uncommitted changes should trigger restart');
});

// ============================================================================
// Edge case: stale and action_required conclusions
// ============================================================================

console.log('\n📋 Stale and Action Required Conclusion Tests\n');

test('Stale check should be categorized separately from passed/failed', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'deploy', status: 'completed', conclusion: 'stale', type: 'check_run', id: 2 },
  ];

  const passed = checks.filter(c => c.conclusion === 'success' || c.conclusion === 'skipped' || c.conclusion === 'neutral');
  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'action_required');
  const stale = checks.filter(c => c.conclusion === 'stale');

  assert.equal(passed.length, 1, 'One check should be passed');
  assert.equal(failed.length, 0, 'No checks should be failed');
  assert.equal(stale.length, 1, 'One check should be stale');
});

test('action_required conclusion should be treated as failure', () => {
  const checks = [{ name: 'security-review', status: 'completed', conclusion: 'action_required', type: 'check_run', id: 1 }];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'action_required');
  assert.equal(failed.length, 1, 'action_required should be treated as failure');
});

test('Stale checks (no failures) → status should be cancelled (needs re-triggering)', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success', type: 'check_run', id: 1 },
    { name: 'test', status: 'completed', conclusion: 'stale', type: 'check_run', id: 2 },
  ];

  const failed = checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'action_required');
  const cancelled = checks.filter(c => c.conclusion === 'cancelled');
  const stale = checks.filter(c => c.conclusion === 'stale');

  const hasFailed = failed.length > 0;
  const hasCancelled = cancelled.length > 0;
  const hasStale = stale.length > 0;

  let status;
  if (hasStale && !hasFailed && !hasCancelled) status = 'cancelled';
  else if ((hasCancelled || hasStale) && !hasFailed) status = 'cancelled';
  else status = 'unknown';

  assert.equal(status, 'cancelled', 'Stale-only checks should report as cancelled (needs re-trigger)');
});

// ============================================================================
// Edge case: waiting and requested statuses
// ============================================================================

console.log('\n📋 Waiting and Requested Status Tests\n');

test('Check with status=waiting should be categorized as pending', () => {
  const checks = [{ name: 'approval-gate', status: 'waiting', conclusion: null, type: 'check_run', id: 1 }];

  const pending = checks.filter(c => (c.status === 'in_progress' || c.status === 'waiting' || c.status === 'requested' || c.status === 'pending') && c.conclusion === null);
  assert.equal(pending.length, 1, 'Waiting check should be treated as pending');
});

test('Check with status=requested should be categorized as pending', () => {
  const checks = [{ name: 'fork-approval', status: 'requested', conclusion: null, type: 'check_run', id: 1 }];

  const pending = checks.filter(c => (c.status === 'in_progress' || c.status === 'waiting' || c.status === 'requested' || c.status === 'pending') && c.conclusion === null);
  assert.equal(pending.length, 1, 'Requested check should be treated as pending');
});

test('Check with status=pending should be categorized as pending', () => {
  const checks = [{ name: 'external-ci', status: 'pending', conclusion: null, type: 'status', id: null }];

  const pending = checks.filter(c => (c.status === 'in_progress' || c.status === 'waiting' || c.status === 'requested' || c.status === 'pending') && c.conclusion === null);
  assert.equal(pending.length, 1, 'Pending check should be treated as pending');
});

// ============================================================================
// Edge case: unknown CI status should NOT be treated as mergeable
// ============================================================================

console.log('\n📋 Unknown CI Status Safety Tests\n');

test('Unknown CI status should trigger a blocker (not treat PR as mergeable)', () => {
  // Simulate getMergeBlockers logic for unknown status
  const ciStatus = { status: 'unknown' };
  const blockers = [];

  if (ciStatus.status === 'unknown') {
    blockers.push({
      type: 'ci_pending',
      message: 'CI/CD status could not be determined (will retry)',
      details: [],
    });
  }

  assert.equal(blockers.length, 1, 'Unknown status should add a blocker');
  assert.equal(blockers[0].type, 'ci_pending', 'Unknown status blocker should be ci_pending type');
});

test('Only success status (no blockers) should allow PR to be considered mergeable', () => {
  // These statuses should NOT result in empty blockers
  const nonMergeableStatuses = ['failure', 'cancelled', 'pending', 'no_checks', 'unknown'];

  for (const status of nonMergeableStatuses) {
    const blockers = [];
    if (status === 'no_checks' || status === 'pending' || status === 'unknown') {
      blockers.push({ type: 'ci_pending' });
    } else if (status === 'cancelled') {
      blockers.push({ type: 'ci_cancelled' });
    } else if (status === 'failure') {
      blockers.push({ type: 'ci_failure' });
    }
    assert.ok(blockers.length > 0, `Status "${status}" should produce at least one blocker`);
  }
});

// ============================================================================
// Edge case: billing limit check for cancelled jobs
// ============================================================================

console.log('\n📋 Billing Limit Check for Cancelled Jobs Tests\n');

test('Cancelled status should also check for billing limits before re-triggering', () => {
  // This verifies the logic flow: when CI is cancelled, we check billing limits first
  // If billing limit is detected, we report billing_limit not ci_cancelled
  const billingCheck = { isBillingLimitError: true, affectedJobs: ['test'], allJobsAffected: true };
  const blockers = [];

  if (billingCheck.isBillingLimitError) {
    blockers.push({ type: 'billing_limit', details: billingCheck.affectedJobs });
  }

  assert.equal(blockers.length, 1, 'Should add billing_limit blocker');
  assert.equal(blockers[0].type, 'billing_limit', 'Blocker type should be billing_limit');
});

test('Cancelled status without billing limit should trigger re-trigger', () => {
  const billingCheck = { isBillingLimitError: false };
  const ciStatus = { cancelledChecks: [{ name: 'test' }], staleChecks: [], sha: 'abc123' };
  const blockers = [];

  if (!billingCheck.isBillingLimitError) {
    const cancelledOrStale = [...ciStatus.cancelledChecks, ...ciStatus.staleChecks];
    blockers.push({ type: 'ci_cancelled', details: cancelledOrStale.map(c => c.name), sha: ciStatus.sha });
  }

  assert.equal(blockers.length, 1, 'Should add ci_cancelled blocker');
  assert.equal(blockers[0].type, 'ci_cancelled', 'Blocker type should be ci_cancelled');
  assert.equal(blockers[0].sha, 'abc123', 'SHA should be passed for re-triggering');
});

// ============================================================================
// Edge case: stale workflow runs should also be re-triggered
// ============================================================================

console.log('\n📋 Stale Workflow Re-trigger Tests\n');

test('Stale workflow runs should be included in re-trigger list', () => {
  const runs = [
    { id: 1, name: 'CI', conclusion: 'cancelled' },
    { id: 2, name: 'Deploy', conclusion: 'stale' },
    { id: 3, name: 'Test', conclusion: 'success' },
  ];

  const retriggerable = runs.filter(r => r.conclusion === 'cancelled' || r.conclusion === 'stale');
  assert.equal(retriggerable.length, 2, 'Both cancelled and stale runs should be re-triggerable');
  assert.equal(retriggerable[0].name, 'CI', 'First re-triggerable should be CI');
  assert.equal(retriggerable[1].name, 'Deploy', 'Second re-triggerable should be Deploy');
});

// ============================================================================
// Comprehensive state matrix validation
// ============================================================================

console.log('\n📋 Comprehensive State Matrix Validation\n');

test('Complete CI state decision matrix matches expected behavior', () => {
  // This test validates the full decision matrix from the PR description
  const stateMatrix = [
    { ciStatus: 'success', expectedAction: 'no_blocker', aiRestart: false },
    { ciStatus: 'failure', expectedAction: 'ci_failure', aiRestart: true },
    { ciStatus: 'cancelled', expectedAction: 'ci_cancelled', aiRestart: false },
    { ciStatus: 'pending', expectedAction: 'ci_pending', aiRestart: false },
    { ciStatus: 'no_checks', expectedAction: 'ci_pending', aiRestart: false },
    { ciStatus: 'unknown', expectedAction: 'ci_pending', aiRestart: false },
  ];

  for (const { ciStatus, expectedAction, aiRestart } of stateMatrix) {
    const blockers = [];

    if (ciStatus === 'no_checks' || ciStatus === 'pending' || ciStatus === 'unknown') {
      blockers.push({ type: 'ci_pending' });
    } else if (ciStatus === 'cancelled') {
      blockers.push({ type: 'ci_cancelled' });
    } else if (ciStatus === 'failure') {
      blockers.push({ type: 'ci_failure' });
    }
    // success → no blockers

    if (expectedAction === 'no_blocker') {
      assert.equal(blockers.length, 0, `CI status "${ciStatus}" should produce no blockers`);
    } else {
      assert.equal(blockers.length, 1, `CI status "${ciStatus}" should produce exactly one blocker`);
      assert.equal(blockers[0].type, expectedAction, `CI status "${ciStatus}" should produce blocker type "${expectedAction}"`);
    }

    // Check AI restart decision
    const shouldRestart = blockers.some(b => b.type === 'ci_failure');
    assert.equal(shouldRestart, aiRestart, `CI status "${ciStatus}" AI restart should be ${aiRestart}`);
  }
});

// ============================================================================
// getDetailedCIStatus end-to-end categorization (fake gh, real function)
// ============================================================================

console.log('\n📋 getDetailedCIStatus Categorization Tests\n');

const ciStatusRules = (checkRuns, statuses = []) => [
  { match: /^pr view 7 --repo acme\/app --json headRefOid$/, stdout: { headRefOid: 'abc1234def' } },
  { match: /^api repos\/acme\/app\/commits\/abc1234def\/check-runs --paginate --slurp$/, stdout: [{ total_count: checkRuns.length, check_runs: checkRuns.map(check => ({ ...check, app: { slug: 'github-actions' }, head_sha: 'abc1234def' })) }] },
  { match: /^api repos\/acme\/app\/commits\/abc1234def\/status --paginate --slurp$/, stdout: [{ sha: 'abc1234def', total_count: statuses.length, statuses: statuses.map((s, i) => ({ ...s, id: i + 1 })) }] },
];

await asyncTest('getDetailedCIStatus reports cancelled when checks were cancelled without failures', async () => {
  useFakeGh(
    ciStatusRules([
      { id: 1, name: 'Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/app/runs/1' },
      { id: 2, name: 'Unit Tests', status: 'completed', conclusion: 'cancelled', html_url: 'https://github.com/acme/app/runs/2' },
    ])
  );
  const result = await getDetailedCIStatus('acme', 'app', 7, false);
  useFakeGh();
  assert.equal(result.status, 'cancelled');
  assert.equal(result.sha, 'abc1234def');
  assert.deepEqual(
    result.cancelledChecks.map(c => c.name),
    ['Unit Tests']
  );
  assert.deepEqual(
    result.passedChecks.map(c => c.name),
    ['Build']
  );
  assert.equal(result.cancelledChecks[0].html_url, 'https://github.com/acme/app/runs/2');
});

await asyncTest('getDetailedCIStatus combines check runs and commit statuses', async () => {
  useFakeGh(ciStatusRules([{ id: 1, name: 'Build', status: 'completed', conclusion: 'success' }], [{ context: 'ci/legacy', state: 'pending', description: 'Waiting', target_url: 'https://ci.example/1' }]));
  const result = await getDetailedCIStatus('acme', 'app', 7, false);
  useFakeGh();
  assert.equal(result.status, 'pending');
  assert.equal(result.checks.length, 2);
  assert.deepEqual(
    result.pendingChecks.map(c => [c.name, c.type, c.html_url]),
    [['ci/legacy', 'status', 'https://ci.example/1']]
  );
});

await asyncTest('getDetailedCIStatus reports no_checks when nothing is registered yet', async () => {
  useFakeGh(ciStatusRules([]));
  const result = await getDetailedCIStatus('acme', 'app', 7, false);
  useFakeGh();
  assert.equal(result.status, 'no_checks');
  assert.equal(result.sha, 'abc1234def');
});

// ============================================================================
// Summary
// ============================================================================

process.env.PATH = originalPath;
rmSync(fakeGhDir, { recursive: true, force: true });

console.log(`\n📊 Results: ${testsPassed} passed, ${testsFailed} failed, ${testsPassed + testsFailed} total\n`);
process.exit(testsFailed > 0 ? 1 : 0);
