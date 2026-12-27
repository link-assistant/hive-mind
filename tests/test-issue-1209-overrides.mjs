#!/usr/bin/env node
// Test script to verify issue #1209 fix: solve options are accepted in overrides
// Tests that --gitkeep-file and other solve-passthrough options work in
// TELEGRAM_SOLVE_OVERRIDES and TELEGRAM_HIVE_OVERRIDES

import { runTest } from './helpers/telegram-dry-run.mjs';

console.log('Testing issue #1209: solve options in overrides...\n');

async function main() {
  const tests = [
    // Test 1: --gitkeep-file in solve-overrides (the exact issue scenario with correct spelling)
    {
      name: 'Issue #1209: --gitkeep-file in solve-overrides',
      args: ['--token', 'test_token_123', '--solve-overrides', '(--attach-logs --verbose --no-tool-check --auto-resume-on-limit-reset --tokens-budget-stats --gitkeep-file)', '--no-hive', '--dry-run'],
      shouldPass: true,
    },

    // Test 2: --getkeep-file (typo) should still fail with helpful error
    {
      name: 'Issue #1209: --getkeep-file (typo) should fail',
      args: ['--token', 'test_token_123', '--solve-overrides', '(--getkeep-file)', '--no-hive', '--dry-run'],
      shouldPass: false,
    },

    // Test 3: --gitkeep-file in hive-overrides (should now pass)
    {
      name: 'Issue #1209: --gitkeep-file in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--verbose --all-issues --gitkeep-file)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 4: --claude-file in hive-overrides (should now pass)
    {
      name: 'Issue #1209: --claude-file in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--verbose --claude-file)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 5: --auto-gitkeep-file in hive-overrides (should now pass)
    {
      name: 'Issue #1209: --auto-gitkeep-file in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--verbose --no-auto-gitkeep-file)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 6: --auto-close-pull-request-on-fail in hive-overrides
    {
      name: 'Issue #1209: --auto-close-pull-request-on-fail in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--auto-close-pull-request-on-fail)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 7: --enable-workspaces in hive-overrides
    {
      name: 'Issue #1209: --enable-workspaces in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--enable-workspaces)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 8: --base-branch in hive-overrides
    {
      name: 'Issue #1209: --base-branch in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--base-branch develop)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 9: --playwright-mcp-auto-cleanup in hive-overrides
    {
      name: 'Issue #1209: --no-playwright-mcp-auto-cleanup in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--no-playwright-mcp-auto-cleanup)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 10: Multiple solve-passthrough options in hive-overrides
    {
      name: 'Issue #1209: Multiple solve-passthrough options in hive-overrides',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--verbose --gitkeep-file --auto-resume-on-errors --auto-restart-on-limit-reset --prompt-subagents-via-agent-commander)', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 11: Full configuration from issue #1209 (corrected spelling)
    {
      name: 'Issue #1209: Full corrected configuration',
      args: [
        '--token',
        'test_token_123',
        '--allowed-chats',
        '(-1002975819706 -1002861722681)',
        '--solve-overrides',
        `(
  --attach-logs
  --verbose
  --no-tool-check
  --auto-resume-on-limit-reset
  --tokens-budget-stats
  --gitkeep-file
)`,
        '--hive-overrides',
        `(
  --all-issues
  --once
  --skip-issues-with-prs
  --attach-logs
  --verbose
  --no-tool-check
  --auto-resume-on-limit-reset
  --tokens-budget-stats
  --gitkeep-file
)`,
        '--dry-run',
      ],
      shouldPass: true,
    },
  ];

  const results = [];
  for (const test of tests) {
    const result = runTest(test);
    results.push(result);
  }

  // Summary
  console.log('\n\n=== Test Summary ===');
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  console.log(`Total: ${results.length} | ✅ Passed: ${passed} | ❌ Failed: ${failed}`);

  if (failed > 0) {
    console.log('\nFailed tests:');
    for (const r of results.filter(r => !r.passed)) {
      console.log(`  ❌ ${r.testName}: ${r.reason}`);
    }
    process.exit(1);
  } else {
    console.log('\n🎉 All tests passed!');
    process.exit(0);
  }
}

main().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
