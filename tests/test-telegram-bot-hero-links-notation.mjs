#!/usr/bin/env node
// Test script for telegram-bot hero example configuration with Links Notation (Issue #623)
// Tests that the exact hero example configuration from README.md works with --configuration and --dry-run

import { runTest } from './helpers/telegram-dry-run.mjs';

console.log('Testing telegram-bot hero example with Links Notation (Issue #623)...\n');

async function main() {
  const tests = [
    // Test 1: Hero example with --configuration option (Issue #623)
    {
      name: 'Issue #623: Hero example with Links Notation',
      args: [
        '--configuration',
        `TELEGRAM_BOT_TOKEN: test_token_hero_example
TELEGRAM_ALLOWED_CHATS: (
  -1002975819706
  -1002861722681
)
TELEGRAM_HIVE_OVERRIDES: (
  --all-issues
  --once
  --auto-fork
  --skip-issues-with-prs
  --attach-logs
  --verbose
  --no-tool-check
)
TELEGRAM_SOLVE_OVERRIDES: (
  --auto-fork
  --auto-continue
  --attach-logs
  --verbose
  --no-tool-check
)
TELEGRAM_BOT_VERBOSE: true`,
        '--dry-run',
      ],
      shouldPass: true,
    },

    // Test 2: Verify individual options are parsed correctly
    {
      name: 'Simplified hero configuration',
      args: [
        '--configuration',
        `TELEGRAM_BOT_TOKEN: test_token
TELEGRAM_ALLOWED_CHATS: (
  -1002975819706
  -1002861722681
)
TELEGRAM_SOLVE_OVERRIDES: (
  --auto-fork
  --verbose
)`,
        '--dry-run',
      ],
      shouldPass: true,
    },

    // Test 3: Verify TELEGRAM_BOT_VERBOSE works
    {
      name: 'Configuration with TELEGRAM_BOT_VERBOSE',
      args: [
        '--configuration',
        `TELEGRAM_BOT_TOKEN: test_token
TELEGRAM_BOT_VERBOSE: true`,
        '--dry-run',
      ],
      shouldPass: true,
    },

    // Test 4: Full hero options with all features
    {
      name: 'Full hero configuration with all options',
      args: [
        '--configuration',
        `TELEGRAM_BOT_TOKEN: test_token_hero_example
TELEGRAM_ALLOWED_CHATS: (
  -1002975819706
  -1002861722681
)
TELEGRAM_HIVE_OVERRIDES: (
  --all-issues
  --once
  --auto-fork
  --skip-issues-with-prs
  --attach-logs
  --verbose
  --no-tool-check
)
TELEGRAM_SOLVE_OVERRIDES: (
  --auto-fork
  --auto-continue
  --attach-logs
  --verbose
  --no-tool-check
)
TELEGRAM_BOT_VERBOSE: true`,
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

  console.log('\n\n=== SUMMARY ===');
  const passed = results.filter(r => r.passed).length;
  const total = results.length;
  console.log(`${passed}/${total} tests passed`);

  results.forEach(r => {
    console.log(`${r.passed ? '✅' : '❌'} ${r.testName}`);
  });

  if (passed === total) {
    console.log('\n✅ All tests passed!');
    console.log('\n📝 Issue #623 resolved: Hero example with Links Notation works correctly!');
    console.log('   The recommended configuration from README.md has been validated:');
    console.log('   hive-telegram-bot --configuration "TELEGRAM_BOT_TOKEN: ... (full config)" --dry-run');
    console.log('\n💡 Users can now use the Links Notation format for cleaner configuration.');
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
