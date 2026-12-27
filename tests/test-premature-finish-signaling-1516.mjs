#!/usr/bin/env node

/**
 * Tests for issue #1516: Premature finish signaling and leaked child processes
 *
 * Verifies that:
 * 1. Process group kill is used on stream timeout (not just parent PID)
 * 2. .gitkeep cleanup runs AFTER completion signals (verifyResults) but BEFORE
 *    the auto-merge watch loop (tightened by issue #2211, see below)
 * 3. drainHandles kills surviving child processes instead of just unreffing them
 */

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;

function assert(condition, testName, details = '') {
  if (condition) {
    console.log(`  \u2705 PASS: ${testName}`);
    passed++;
  } else {
    console.log(`  \u274c FAIL: ${testName}`);
    if (details) console.log(`     ${details}`);
    failed++;
  }
}

// ═══════════════════════════════════════════════════════════════════
// Test Suite 1: Process group kill on stream timeout
// ═══════════════════════════════════════════════════════════════════
console.log('\n\ud83e\uddea Test Suite 1: Process group kill on stream timeout (Issue #1516)');
console.log('\u2500'.repeat(60));

{
  const claudeLibContent = await readFile(join(__dirname, '..', 'src', 'lib/agents/tools/claude.mjs'), 'utf-8');

  // Test: killProcessTree helper exists
  assert(claudeLibContent.includes('const killProcessTree'), 'killProcessTree helper function exists in lib/agents/tools/claude.mjs', 'Expected a killProcessTree helper for process group killing');

  // Test: Process group kill uses negative PID
  assert(claudeLibContent.includes('process.kill(-pid'), 'killProcessTree sends signal to negative PID (process group)', 'Expected process.kill(-pid, signal) for process group kill');

  // Test: forceExitOnTimeout uses killProcessTree instead of direct execCommand.kill
  const forceExitSection = claudeLibContent.substring(claudeLibContent.indexOf('const forceExitOnTimeout'), claudeLibContent.indexOf('// Issue #1472'));
  assert(forceExitSection.includes("killProcessTree('SIGTERM')"), 'forceExitOnTimeout uses killProcessTree for SIGTERM', "Expected killProcessTree('SIGTERM') in forceExitOnTimeout");

  assert(forceExitSection.includes("killProcessTree('SIGKILL')"), 'forceExitOnTimeout uses killProcessTree for SIGKILL follow-up', "Expected killProcessTree('SIGKILL') in the 5-second follow-up timeout");

  // Test: Issue #1516 comment present
  assert(claudeLibContent.includes('Issue #1516'), 'lib/agents/tools/claude.mjs references Issue #1516 in comments');

  // Test: killProcessTree has fallback to execCommand.kill
  assert(claudeLibContent.includes('execCommand.kill(signal)'), 'killProcessTree falls back to execCommand.kill when process group kill fails', 'Expected fallback: execCommand.kill(signal)');
}

// ═══════════════════════════════════════════════════════════════════
// Test Suite 2: .gitkeep cleanup ordering in solve.mjs
// ═══════════════════════════════════════════════════════════════════
console.log('\n\ud83e\uddea Test Suite 2: .gitkeep cleanup ordering (Issue #1516, #2211)');
console.log('\u2500'.repeat(60));

{
  const solveMjsContent = await readFile(join(__dirname, '..', 'src', 'cli/solve.mjs'), 'utf-8');

  // Test: cleanupClaudeFile is called AFTER verifyResults
  const verifyResultsPos = solveMjsContent.indexOf('const verifyResult = await verifyResults(');
  const autoMergePos = solveMjsContent.indexOf('startAutoRestartUntilMergeable(');
  const endWorkSessionPos = solveMjsContent.indexOf('await endWorkSession(');

  // Find the cleanupClaudeFile call that uses claudeCommitHash (the main cleanup)
  const mainCleanupPattern = 'await cleanupClaudeFile(tempDir, branchName, claudeCommitHash, argv)';
  const mainCleanupPos = solveMjsContent.indexOf(mainCleanupPattern);

  assert(mainCleanupPos > 0, 'Main cleanupClaudeFile call exists in solve.mjs', `Expected pattern: ${mainCleanupPattern}`);

  assert(mainCleanupPos > verifyResultsPos, 'cleanupClaudeFile runs AFTER verifyResults', `cleanupClaudeFile at pos ${mainCleanupPos}, verifyResults at pos ${verifyResultsPos}`);

  // Issue #2211: this used to assert the opposite (cleanup AFTER the auto-merge
  // loop). That ordering let --auto-merge merge the placeholder commit into the
  // default branch and revert it 4 seconds later on a branch nobody reads again:
  // https://github.com/konard/audio-decomposer/pull/3. The #1516 invariant that
  // matters is "after verifyResults", not "after the merge loop".
  assert(mainCleanupPos < autoMergePos, 'cleanupClaudeFile runs BEFORE startAutoRestartUntilMergeable (Issue #2211)', `cleanupClaudeFile at pos ${mainCleanupPos}, autoMerge at pos ${autoMergePos}`);

  assert(mainCleanupPos < endWorkSessionPos, 'cleanupClaudeFile runs BEFORE endWorkSession', `cleanupClaudeFile at pos ${mainCleanupPos}, endWorkSession at pos ${endWorkSessionPos}`);

  // Test: Comment explains the reason for the ordering
  const cleanupComment = solveMjsContent.substring(Math.max(0, mainCleanupPos - 1600), mainCleanupPos);
  assert(cleanupComment.includes('Issue #1516') && cleanupComment.includes('Issue #2211'), 'Comment above the main cleanup explains both orderings (#1516 after verifyResults, #2211 before the merge loop)', 'Expected a comment citing Issue #1516 and Issue #2211 above the cleanupClaudeFile call');

  // Test: No cleanupClaudeFile call between showSessionSummary and verifyResults
  const sessionSummaryPos = solveMjsContent.indexOf('await showSessionSummary(');
  const sectionBetween = solveMjsContent.substring(sessionSummaryPos, verifyResultsPos);
  assert(!sectionBetween.includes('await cleanupClaudeFile(tempDir, branchName, claudeCommitHash'), 'No cleanupClaudeFile(claudeCommitHash) between showSessionSummary and verifyResults', 'cleanupClaudeFile should NOT run before verifyResults to avoid premature new commits');
}

// ═══════════════════════════════════════════════════════════════════
// Test Suite 3: drainHandles reports surviving child processes as errors
// ═══════════════════════════════════════════════════════════════════
console.log('\n\ud83e\uddea Test Suite 3: drainHandles reports surviving child processes (Issue #1516)');
console.log('\u2500'.repeat(60));

{
  const exitHandlerContent = await readFile(join(__dirname, '..', 'src', 'lib/runtime/exit-handler.mjs'), 'utf-8');

  // Find the section that handles ChildProcess in drainHandles
  const childProcessSection = exitHandlerContent.substring(exitHandlerContent.indexOf('// 3.'), exitHandlerContent.indexOf('// 4.'));

  // Test: drainHandles does NOT silently kill child processes (we want to surface root causes)
  assert(!childProcessSection.includes("handle.kill('SIGTERM')"), 'drainHandles does NOT silently SIGTERM surviving child processes (surfaces root cause instead)', "Expected NO handle.kill('SIGTERM') — surviving processes should be reported as errors, not silently killed");

  // Test: drainHandles reports surviving child processes as errors
  assert(childProcessSection.includes('ERROR: Surviving ChildProcess detected'), 'drainHandles reports surviving ChildProcess as an error', 'Expected error message about surviving ChildProcess');

  // Test: drainHandles logs at error level
  assert(childProcessSection.includes("level: 'error'"), 'drainHandles logs surviving ChildProcess at error level', "Expected { level: 'error' } in log call");

  // Test: drainHandles still calls .unref() so Node can exit
  assert(childProcessSection.includes('handle.unref()'), 'drainHandles still calls .unref() so Node.js can exit', 'Expected handle.unref() to still be called');

  // Test: Issue #1516 comment present
  assert(exitHandlerContent.includes('Issue #1516'), 'lib/runtime/exit-handler.mjs references Issue #1516 in comments');

  // Test: Comment explains WHY we don't kill (root cause investigation)
  assert(childProcessSection.includes('root cause'), 'Comment explains that we report errors to investigate root causes', 'Expected comment about root cause investigation');
}

// ═══════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════
console.log('\n' + '\u2500'.repeat(60));
console.log(`\ud83c\udfc1 Results: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  process.exit(1);
}
