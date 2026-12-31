#!/usr/bin/env node
// Test file for issue #1845 (requirement R2): "On all failures we automatically commit
// uncommitted changes by default."
//
// The tool-failure chokepoint in solve.mjs already auto-commits, but the EXCEPTION paths
// (uncaught exception, unhandled rejection, and the top-level catch via
// handleMainExecutionError) used to exit WITHOUT preserving the work the agent left on disk.
// handleFailure() in lib/github/solve/error-handlers.mjs now performs the same guarded auto-commit
// at the start, gated by criticalErrorRecovery.autoCommitUncommittedChanges and the presence
// of cleanupContext.tempDir.
//
// These tests drive handleFailure() with a scriptable command-stream `$` double (no real git
// or network) and assert the commit happens exactly when it should — and never throws.
//
// Run with: node tests/test-issue-1845-failure-auto-commit.mjs
// @see https://github.com/link-assistant/hive-mind/issues/1845

import assert from 'assert';

const { handleFailure } = await import('../src/lib/github/solve/error-handlers.mjs');
const { criticalErrorRecovery } = await import('../src/lib/config/config.mjs');

console.log('Testing failure-path auto-commit (Issue #1845, R2)\n');

let passed = 0;
let failed = 0;

const testAsync = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ❌ ${name}`);
    console.log(`     Error: ${error.message}`);
    failed++;
  }
};

const noopLog = async () => {};

// Scriptable command-stream `$` double: records every command and returns a dirty/clean
// `git status --porcelain` as configured. Mirrors the pattern used in the #1834 test.
const makeFake$ = (statusOutput = '') => {
  const calls = [];
  const fake =
    () =>
    async (strings, ...values) => {
      const cmd = strings.reduce((text, part, index) => `${text}${part}${index < values.length ? values[index] : ''}`, '');
      calls.push(cmd);
      if (cmd.includes('git rev-parse --verify HEAD')) return { code: 0, stdout: '4'.repeat(40) };
      if (cmd.includes('git ls-remote')) return { code: 0, stdout: '3'.repeat(40) + '\trefs/heads/issue-1845' };
      if (cmd.includes('git status')) return { code: 0, stdout: statusOutput, stderr: '' };
      // Issue #2315: the work is snapshotted through a private index, so the plumbing must answer.
      if (cmd.includes('git rev-parse --git-path')) return { code: 0, stdout: '.git/hive-mind-recovery.index', stderr: '' };
      if (cmd.includes('git write-tree')) return { code: 0, stdout: '1111111111111111111111111111111111111111', stderr: '' };
      if (cmd.includes('git rev-parse HEAD^{tree}')) return { code: 0, stdout: '2222222222222222222222222222222222222222', stderr: '' };
      if (cmd.includes('git commit-tree')) return { code: 0, stdout: '3333333333333333333333333333333333333333', stderr: '' };
      // Issue #4252: the PR branch is checked out, so the commit goes straight to it.
      if (cmd.includes('git symbolic-ref')) return { code: 0, stdout: 'issue-1845', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
  fake.calls = calls;
  return fake;
};

// Base options that make handleFailure a no-op apart from the auto-commit step:
//  - disableReportIssue → handleErrorWithIssueCreation returns early (no network)
//  - shouldAttachLogs false → no log upload
//  - global without createdPR / autoClosePullRequestOnFail → no PR close
const baseOptions = (fake$, cleanupContext) => ({
  error: new Error('boom: API Error: Output blocked by content filtering policy'),
  errorType: 'execution',
  shouldAttachLogs: false,
  argv: { disableReportIssue: true, noIssueCreation: true },
  global: {},
  owner: null,
  repo: null,
  log: noopLog,
  getLogFile: () => null,
  attachLogToGitHub: async () => false,
  cleanErrorMessage: e => (e && e.message) || String(e),
  sanitizeLogContent: x => x,
  cleanupContext,
  $: fake$,
});

console.log('=== Config sanity ===');
await testAsync('autoCommitUncommittedChanges defaults to true (preserve work on failures)', async () => {
  assert.strictEqual(criticalErrorRecovery.autoCommitUncommittedChanges, true, 'Auto-commit must be ON by default');
});

console.log('\n=== handleFailure auto-commit behaviour ===');

// Issue #4252: the work is committed directly to the PR branch (built in a private index, #2315).
await testAsync('Commits uncommitted work directly to the PR branch when cleanupContext.tempDir is set and tree is dirty', async () => {
  const fake$ = makeFake$(' M src/foo.mjs');
  await handleFailure(baseOptions(fake$, { tempDir: '/tmp/none', branchName: 'issue-1845' }));
  assert(
    fake$.calls.some(c => c.includes('git status')),
    'Should inspect the working tree'
  );
  assert(
    fake$.calls.some(c => c.includes('GIT_INDEX_FILE') && c.includes('git add')),
    'Should stage the uncommitted changes in a private index'
  );
  assert(
    fake$.calls.some(c => c.includes('git commit-tree')),
    'Should commit the preserved work'
  );
  assert(
    fake$.calls.some(c => c.includes('git update-ref') && c.includes('refs/heads/issue-1845')),
    'Should fast-forward the PR branch to the auto-commit'
  );
  assert(
    fake$.calls.some(c => c.includes('git push origin 3333333333333333333333333333333333333333:refs/heads/issue-1845')),
    'Should push the exact auto-commit to the PR branch'
  );
  assert(!fake$.calls.some(c => c.includes('refs/heads/recovery/')), 'Must not divert the work to a recovery branch');
  assert(!fake$.calls.some(c => c.includes('git push --force')), 'Must never force-push the PR branch');
  assert(!fake$.calls.some(c => /git (add -A|commit )/.test(c) && !c.includes('GIT_INDEX_FILE')), 'Must not stage the whole tree (#2315 filtering)');
});

await testAsync('Does NOT commit when the working tree is clean', async () => {
  const fake$ = makeFake$('');
  await handleFailure(baseOptions(fake$, { tempDir: '/tmp/none', branchName: 'issue-1845' }));
  assert(
    fake$.calls.some(c => c.includes('git status')),
    'Should still inspect the working tree'
  );
  assert(!fake$.calls.some(c => c.includes('git commit')), 'Must not commit on a clean tree');
});

await testAsync('Skips the auto-commit entirely when cleanupContext is absent', async () => {
  const fake$ = makeFake$(' M src/foo.mjs');
  await handleFailure(baseOptions(fake$, undefined));
  assert(!fake$.calls.some(c => c.includes('git status')), 'No cleanupContext → no git inspection at all');
});

await testAsync('Skips the auto-commit when cleanupContext has no tempDir (nothing checked out yet)', async () => {
  const fake$ = makeFake$(' M src/foo.mjs');
  await handleFailure(baseOptions(fake$, { tempDir: null, branchName: null }));
  assert(!fake$.calls.some(c => c.includes('git status')), 'No tempDir → no git inspection');
});

await testAsync('Never throws even if git commands fail (auto-commit must not mask the original error)', async () => {
  const throwing$ = () => async () => {
    throw new Error('git exploded');
  };
  // Should resolve (not reject) — handleFailure must swallow auto-commit failures.
  await handleFailure(baseOptions(throwing$, { tempDir: '/tmp/none', branchName: 'b' }));
});

// ============================================================
// Summary
// ============================================================
console.log('\n' + '='.repeat(50));
console.log(`Test Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));

if (failed > 0) {
  console.log('\nSome tests failed!');
  process.exit(1);
} else {
  console.log('\nAll tests passed!');
  process.exit(0);
}
