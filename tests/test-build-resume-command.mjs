#!/usr/bin/env node

/**
 * Test suite for command builder functions in lib/agents/claude/runtime/command-builder.mjs
 * Tests that the Claude CLI resume and initial commands are generated correctly
 * using the (cd ... && claude ...) pattern
 *
 * Two types of resume commands are supported:
 * - Interactive resume: Short command that opens Claude Code in interactive mode
 * - Autonomous resume: Full command with all flags to run autonomously
 *
 * Related issue: https://github.com/link-assistant/hive-mind/issues/942
 *
 * Note: These command builders are specifically designed for Claude CLI (--tool claude)
 * and are placed in the lib/agents/claude/runtime/command-builder.mjs file as per user requirements.
 */

import { buildClaudeResumeCommand, buildClaudeAutonomousResumeCommand, buildClaudeInitialCommand } from '../src/lib/agents/claude/runtime/command-builder.mjs';
import { buildSolveResumeCommand } from '../src/lib/github/solve/results.mjs';

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, testFn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    testFn();
    console.log('\x1b[32m\u2713 PASSED\x1b[0m');
    testsPassed++;
  } catch (error) {
    console.log(`\x1b[31m\u2717 FAILED: ${error.message}\x1b[0m`);
    testsFailed++;
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected "${expected}", got "${actual}"`);
  }
}

function assertTrue(value, message) {
  if (!value) {
    throw new Error(`${message}: expected truthy value, got "${value}"`);
  }
}

function assertContains(haystack, needle, message) {
  if (!haystack.includes(needle)) {
    throw new Error(`${message}: expected "${haystack}" to contain "${needle}"`);
  }
}

function assertNotContains(haystack, needle, message) {
  if (haystack.includes(needle)) {
    throw new Error(`${message}: expected "${haystack}" to NOT contain "${needle}"`);
  }
}

// === buildClaudeResumeCommand tests ===

runTest('buildClaudeResumeCommand: generates command with (cd ... && claude --resume ...) pattern', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123-def456-ghi789',
  });

  assertEqual(cmd, '(cd "/tmp/gh-issue-solver-1234567890" && claude --resume abc123-def456-ghi789)', 'Should generate exact command pattern');
});

runTest('buildClaudeResumeCommand: contains cd command', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, 'cd ', 'Should contain cd command');
});

runTest('buildClaudeResumeCommand: contains quoted tempDir', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, '"/tmp/gh-issue-solver-1234567890"', 'Should contain quoted tempDir');
});

runTest('buildClaudeResumeCommand: contains claude --resume', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, 'claude --resume', 'Should contain claude --resume');
});

runTest('buildClaudeResumeCommand: contains session ID', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: '4c549ec6-3204-4312-b8e2-5f04113b2f86',
  });

  assertContains(cmd, '4c549ec6-3204-4312-b8e2-5f04113b2f86', 'Should contain session ID');
});

runTest('buildClaudeResumeCommand: uses subshell parentheses', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertTrue(cmd.startsWith('('), 'Should start with opening parenthesis');
  assertTrue(cmd.endsWith(')'), 'Should end with closing parenthesis');
});

runTest('buildClaudeResumeCommand: uses && to chain commands', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, ' && ', 'Should contain && to chain commands');
});

runTest('buildClaudeResumeCommand: handles paths with spaces', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/path with spaces/work-dir',
    sessionId: 'abc123',
  });

  assertContains(cmd, '"/tmp/path with spaces/work-dir"', 'Should properly quote path with spaces');
});

runTest('buildClaudeResumeCommand: includes model when specified', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
    model: 'sonnet',
  });

  assertContains(cmd, '--model sonnet', 'Should include --model');
});

runTest('buildClaudeResumeCommand: does not include model when not specified', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertNotContains(cmd, '--model', 'Should NOT include --model when not specified');
});

runTest('buildClaudeResumeCommand: uses custom claude path', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
    claudePath: '/usr/local/bin/claude',
  });

  assertContains(cmd, '/usr/local/bin/claude', 'Should use custom claude path');
});

runTest('buildClaudeResumeCommand: includes both model and custom path', () => {
  const cmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
    claudePath: '/usr/local/bin/claude',
    model: 'opus',
  });

  assertEqual(cmd, '(cd "/tmp/gh-issue-solver-1234567890" && /usr/local/bin/claude --resume abc123 --model opus)', 'Should include both custom path and model');
});

// === buildClaudeAutonomousResumeCommand tests ===

runTest('buildClaudeAutonomousResumeCommand: generates command with (cd ... && claude --resume ...) pattern', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123-def456-ghi789',
  });

  assertContains(cmd, '(cd "/tmp/gh-issue-solver-1234567890" && claude --resume abc123-def456-ghi789', 'Should generate correct pattern');
});

runTest('buildClaudeAutonomousResumeCommand: includes output-format stream-json', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, '--output-format stream-json', 'Should include --output-format stream-json');
});

runTest('buildClaudeAutonomousResumeCommand: includes dangerously-skip-permissions', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, '--dangerously-skip-permissions', 'Should include --dangerously-skip-permissions');
});

runTest('buildClaudeAutonomousResumeCommand: includes Continue prompt', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertContains(cmd, "-p 'Continue.'", 'Should include a shell-quoted continuation prompt');
});

runTest('buildClaudeAutonomousResumeCommand: includes model when specified', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
    model: 'sonnet',
  });

  assertContains(cmd, '--model sonnet', 'Should include --model');
});

runTest('buildClaudeAutonomousResumeCommand: does not include model when not specified', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertNotContains(cmd, '--model', 'Should NOT include --model when not specified');
});

runTest('buildClaudeAutonomousResumeCommand: uses custom claude path', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
    claudePath: '/usr/local/bin/claude',
  });

  assertContains(cmd, '/usr/local/bin/claude', 'Should use custom claude path');
});

runTest('buildClaudeAutonomousResumeCommand: uses subshell parentheses', () => {
  const cmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertTrue(cmd.startsWith('('), 'Should start with opening parenthesis');
  assertTrue(cmd.endsWith(')'), 'Should end with closing parenthesis');
});

runTest('buildClaudeAutonomousResumeCommand: different from interactive resume command', () => {
  const interactiveCmd = buildClaudeResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });
  const autonomousCmd = buildClaudeAutonomousResumeCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    sessionId: 'abc123',
  });

  assertTrue(autonomousCmd.length > interactiveCmd.length, 'Autonomous command should be longer than interactive');
  assertContains(autonomousCmd, '--dangerously-skip-permissions', 'Autonomous should have skip permissions');
  assertNotContains(interactiveCmd, '--dangerously-skip-permissions', 'Interactive should NOT have skip permissions');
});

// === buildClaudeInitialCommand tests ===

runTest('buildClaudeInitialCommand: generates command with (cd ... && claude ...) pattern', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
  });

  assertContains(cmd, '(cd "/tmp/gh-issue-solver-1234567890" && claude ', 'Should generate correct pattern');
  assertNotContains(cmd, '--resume', 'Should NOT contain --resume');
});

runTest('buildClaudeInitialCommand: includes default output format', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
  });

  assertContains(cmd, '--output-format stream-json', 'Should include --output-format stream-json');
});

runTest('buildClaudeInitialCommand: includes dangerously-skip-permissions', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
  });

  assertContains(cmd, '--dangerously-skip-permissions', 'Should include --dangerously-skip-permissions');
});

runTest('buildClaudeInitialCommand: includes verbose when set', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    verbose: true,
  });

  assertContains(cmd, '--verbose', 'Should include --verbose');
});

runTest('buildClaudeInitialCommand: does not include verbose when false', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    verbose: false,
  });

  assertNotContains(cmd, '--verbose', 'Should NOT include --verbose when false');
});

runTest('buildClaudeInitialCommand: includes model when specified', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    model: 'claude-opus-4-5-20251101',
  });

  assertContains(cmd, '--model claude-opus-4-5-20251101', 'Should include --model');
});

runTest('buildClaudeInitialCommand: uses custom claude path', () => {
  const cmd = buildClaudeInitialCommand({
    tempDir: '/tmp/gh-issue-solver-1234567890',
    claudePath: '/usr/local/bin/claude',
  });

  assertContains(cmd, '/usr/local/bin/claude', 'Should use custom claude path');
});

// === buildSolveResumeCommand tests (Issue #942 - 3rd resume option) ===

runTest('buildSolveResumeCommand: includes node, script, and issue URL', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://github.com/owner/repo/issues/1',
    sessionId: 'abc123',
    nodePath: '/usr/bin/node',
    scriptPath: '/path/to/solve.mjs',
  });

  assertContains(cmd, '"/usr/bin/node"', 'Should quote nodePath');
  assertContains(cmd, '"/path/to/solve.mjs"', 'Should quote scriptPath');
  assertContains(cmd, '"https://github.com/owner/repo/issues/1"', 'Should quote issueUrl');
  assertContains(cmd, '--resume "abc123"', 'Should include --resume with sessionId');
});

runTest('buildSolveResumeCommand: omits --tool for claude (default)', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tool: 'claude',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertNotContains(cmd, '--tool', 'Should NOT include --tool for claude');
});

runTest('buildSolveResumeCommand: includes --tool for codex', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tool: 'codex',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--tool "codex"', 'Should include --tool "codex"');
});

runTest('buildSolveResumeCommand: includes --tool for gemini', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tool: 'gemini',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--tool "gemini"', 'Should include --tool "gemini"');
});

runTest('buildSolveResumeCommand: includes model when specified', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    model: 'sonnet',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--model "sonnet"', 'Should include --model with value');
});

runTest('buildSolveResumeCommand: includes fallback-model when specified', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    fallbackModel: 'opus',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--fallback-model "opus"', 'Should include --fallback-model');
});

runTest('buildSolveResumeCommand: includes working-directory when tempDir provided', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tempDir: '/tmp/gh-issue-solver-1234567890',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--working-directory "/tmp/gh-issue-solver-1234567890"', 'Should preserve working directory');
});

runTest('buildSolveResumeCommand: handles paths with spaces via quoting', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tempDir: '/tmp/dir with spaces',
    nodePath: '/usr/bin/node',
    scriptPath: '/path with spaces/solve.mjs',
  });

  assertContains(cmd, '"/path with spaces/solve.mjs"', 'Should quote script path with spaces');
  assertContains(cmd, '"/tmp/dir with spaces"', 'Should quote tempDir with spaces');
});

runTest('buildSolveResumeCommand: combines tool, model, fallback-model, and working-directory', () => {
  const cmd = buildSolveResumeCommand({
    issueUrl: 'https://example.com/issue/1',
    sessionId: 'abc',
    tool: 'codex',
    model: 'gpt-5',
    fallbackModel: 'gpt-4',
    tempDir: '/tmp/work',
    nodePath: '/usr/bin/node',
    scriptPath: '/solve.mjs',
  });

  assertContains(cmd, '--tool "codex"', 'Should preserve tool');
  assertContains(cmd, '--model "gpt-5"', 'Should preserve model');
  assertContains(cmd, '--fallback-model "gpt-4"', 'Should preserve fallback-model');
  assertContains(cmd, '--working-directory "/tmp/work"', 'Should preserve working directory');
});

// === Summary ===

console.log('\n' + '='.repeat(50));
console.log(`Test results: ${testsPassed} passed, ${testsFailed} failed`);
console.log('='.repeat(50));

if (testsFailed > 0) {
  process.exit(1);
}
