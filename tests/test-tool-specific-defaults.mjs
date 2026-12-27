#!/usr/bin/env node

/**
 * Test suite for tool-specific default values in solve.mjs
 * Issue #1158: --tool agent should default to --gitkeep-file instead of --claude-file
 * Issue #1385: --gitkeep-file enabled by default for all --tools (including --tool claude)
 */

import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const solvePath = join(__dirname, '..', 'src', 'cli/solve.mjs');

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, testFn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    testFn();
    console.log('✅ PASSED');
    testsPassed++;
  } catch (error) {
    console.log(`❌ FAILED: ${error.message}`);
    testsFailed++;
  }
}

// Paths go to the shell through the environment, not string interpolation,
// so a checkout path with spaces or shell characters cannot change the command.
const commandEnv = { ...process.env, SOLVE_PATH: solvePath };

function execCommand(command) {
  try {
    return execSync(command, { encoding: 'utf8', stdio: 'pipe', env: commandEnv });
  } catch (error) {
    // For commands that exit with non-zero, we still want the output
    return error.stdout || error.stderr || error.message;
  }
}

// Test 1: Verify --help shows updated descriptions for claude-file
runTest('--claude-file description does not claim to be the default', () => {
  const output = execCommand(`"$SOLVE_PATH" --help 2>&1`);
  if (output.includes('default for --tool claude')) {
    throw new Error('--claude-file description should not mention it is default for --tool claude anymore');
  }
});

// Test 2: Verify --help shows updated descriptions for gitkeep-file
runTest('--gitkeep-file description mentions it is default for all tools', () => {
  const output = execCommand(`"$SOLVE_PATH" --help 2>&1`);
  // The help text may be wrapped across lines, so check for key parts
  if (!output.includes('default for all')) {
    throw new Error('--gitkeep-file description should mention it is default for all --tool values');
  }
});

// Test 3: Verify --tool claude with --dry-run defaults to .gitkeep (not CLAUDE.md)
runTest('--tool claude defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool claude --dry-run --skip-tool-connection-check 2>&1`);
  // In dry-run mode, should NOT explicitly create CLAUDE.md without the flag
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool claude should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 4: Verify --tool agent with --dry-run shows .gitkeep creation
runTest('--tool agent defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool agent --dry-run --skip-tool-connection-check 2>&1`);
  // In dry-run mode with --tool agent, should use .gitkeep by default
  // Note: This test checks for absence of CLAUDE.md being explicitly created when agent is selected
  // The actual behavior is validated by the logging output
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool agent should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 5: Verify --tool opencode with --dry-run shows .gitkeep creation
runTest('--tool opencode defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool opencode --dry-run --skip-tool-connection-check 2>&1`);
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool opencode should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 6: Verify --tool codex with --dry-run shows .gitkeep creation
runTest('--tool codex defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool codex --dry-run --skip-tool-connection-check 2>&1`);
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool codex should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 7: Verify --tool gemini with --dry-run shows .gitkeep creation
runTest('--tool gemini defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool gemini --dry-run --skip-tool-connection-check 2>&1`);
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool gemini should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 8: Verify --tool qwen with --dry-run shows .gitkeep creation
runTest('--tool qwen defaults to .gitkeep', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool qwen --dry-run --skip-tool-connection-check 2>&1`);
  if (output.includes('Creating:') && output.includes('CLAUDE.md') && !output.includes('.gitkeep')) {
    throw new Error('--tool qwen should default to .gitkeep, not CLAUDE.md');
  }
});

// Test 9: Verify explicit --claude-file overrides default for --tool agent
runTest('explicit --claude-file overrides --tool agent default', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool agent --claude-file --dry-run --skip-tool-connection-check 2>&1`);
  // When --claude-file is explicitly provided, it should be used even with --tool agent
  // Check that the command accepts the combination without error about mutual exclusivity
  if (output.includes('mutually exclusive')) {
    throw new Error('explicit --claude-file should work with --tool agent');
  }
});

// Test 10: Verify explicit --gitkeep-file overrides default for --tool claude
runTest('explicit --gitkeep-file overrides --tool claude default', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --tool claude --gitkeep-file --dry-run --skip-tool-connection-check 2>&1`);
  // When --gitkeep-file is explicitly provided, it should be used even with --tool claude
  if (output.includes('mutually exclusive')) {
    throw new Error('explicit --gitkeep-file should work with --tool claude');
  }
});

// Test 11: Verify mutual exclusivity still works when both are explicit
runTest('mutual exclusivity enforced when both explicitly set', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --claude-file --gitkeep-file --dry-run --skip-tool-connection-check 2>&1`);
  // The error message contains "mutually exclusive"
  if (!output.includes('--claude-file and --gitkeep-file are mutually exclusive')) {
    throw new Error('should reject when both --claude-file and --gitkeep-file are explicitly set');
  }
});

// Test 12: Verify both cannot be disabled
runTest('cannot disable both claude-file and gitkeep-file', () => {
  const output = execCommand(`"$SOLVE_PATH" https://github.com/test/test/issues/1 --no-claude-file --no-gitkeep-file --dry-run --skip-tool-connection-check 2>&1`);
  // The error message says "Cannot disable both"
  if (!output.includes('Cannot disable both --claude-file and --gitkeep-file')) {
    throw new Error('should reject when both are disabled');
  }
});

// Summary
console.log('\n' + '='.repeat(50));
console.log(`Test Results for tool-specific defaults:`);
console.log(`  ✅ Passed: ${testsPassed}`);
console.log(`  ❌ Failed: ${testsFailed}`);
console.log('='.repeat(50));

// Exit with appropriate code
process.exit(testsFailed > 0 ? 1 : 0);
