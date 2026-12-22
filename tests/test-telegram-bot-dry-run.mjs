#!/usr/bin/env node
// Test script to verify telegram-bot --dry-run mode for issue #487
// Tests that the command structure from issue #487 now passes with --dry-run

import { runTest } from './helpers/telegram-dry-run.mjs';

console.log('Testing telegram-bot --dry-run mode...\n');

async function main() {
  const tests = [
    // Test 1: The command structure from issue #487
    {
      name: 'Issue #487: Command structure with --dry-run',
      args: [
        '--token',
        '1234567890:' + 'X'.repeat(35),
        '--allowed-chats',
        '(-1002975819706 -1002861722681)',
        '--no-hive',
        '--solve-overrides',
        `(
  --auto-continue
  --attach-logs
  --verbose
  --no-tool-check
)`,
        '--dry-run',
      ],
      shouldPass: true,
    },

    // Test 2: --dry-run with valid solve-overrides
    {
      name: 'Valid solve-overrides with --dry-run',
      args: ['--token', 'test_token_123', '--solve-overrides', '(--auto-continue --attach-logs)', '--dry-run'],
      shouldPass: true,
    },

    // Test 3: --dry-run with valid hive-overrides
    {
      name: 'Valid hive-overrides with --dry-run',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--verbose --all-issues)', '--dry-run'],
      shouldPass: true,
    },

    // Test 4: --dry-run with both commands disabled
    {
      name: 'Both commands disabled with --dry-run',
      args: ['--token', 'test_token_123', '--no-hive', '--no-solve', '--dry-run'],
      shouldPass: true,
    },

    // Test 5: --dry-run with invalid solve-overrides (should fail)
    {
      name: 'Invalid solve-overrides with --dry-run (should fail)',
      args: ['--token', 'test_token_123', '--solve-overrides', '(--invalid-option-xyz)', '--dry-run'],
      shouldPass: false,
    },

    // Test 6: --dry-run with invalid hive-overrides (should fail)
    {
      name: 'Invalid hive-overrides with --dry-run (should fail)',
      args: ['--token', 'test_token_123', '--hive-overrides', '(--invalid-option-abc)', '--dry-run'],
      shouldPass: false,
    },

    // Test 7: --no-hive with solve-overrides (from related issue #484)
    {
      name: 'Issue #484: --no-hive with solve-overrides',
      args: ['--token', 'test_token_123', '--no-hive', '--solve-overrides', '(--auto-continue --verbose)', '--dry-run'],
      shouldPass: true,
    },

    // Test 8: --no-solve with hive-overrides
    {
      name: '--no-solve with hive-overrides',
      args: ['--token', 'test_token_123', '--no-solve', '--hive-overrides', '(--verbose)', '--dry-run'],
      shouldPass: true,
    },

    // Test 9: Test with allowed-chats in lino format
    {
      name: 'Complex allowed-chats with --dry-run',
      args: [
        '--token',
        'test_token_123',
        '--allowed-chats',
        `(
  -1001234567890
  -1009876543210
  123456789
)`,
        '--dry-run',
      ],
      shouldPass: true,
    },

    // Test 10: All options together (realistic scenario)
    {
      name: 'Full configuration with --dry-run',
      args: ['--token', 'test_token_123', '--allowed-chats', '(-1001234567890 -1009876543210)', '--solve-overrides', '(--auto-continue --attach-logs --verbose)', '--hive-overrides', '(--verbose --all-issues)', '--dry-run'],
      shouldPass: true,
    },
  ];

  const results = [];
  for (const test of tests) {
    const result = runTest(test, 30000);
    results.push(result);
  }

  console.log('\n\n=== SUMMARY ===');
  const passed = results.filter(r => r.passed).length;
  const total = results.length;
  console.log(`${passed}/${total} tests passed`);

  results.forEach(r => {
    console.log(`${r.passed ? '✅' : '❌'} ${r.testName}`);
  });

  if (passed === total) {
    console.log('\n✅ All tests passed!');
    console.log('\n📝 The command from issue #487 now works correctly with --dry-run:');
    console.log('   hive-telegram-bot --token ... --allowed-chats "(...)" --no-hive --solve-overrides "(...)" --dry-run');
    process.exit(0);
  } else {
    console.log('\n❌ Some tests failed');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Test suite error:', err);
  process.exit(1);
});
