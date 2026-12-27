#!/usr/bin/env node
// Test to verify that --prompt-explore-sub-agent option correctly modifies system prompt

import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ANSI color codes
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
};

const log = (message, color = 'reset') => {
  console.log(`${colors[color]}${message}${colors.reset}`);
};

const testName = 'Prompt Explore Sub-Agent Option Test';
log(`\n📋 Running: ${testName}`, 'blue');
log('─'.repeat(60), 'blue');

let passed = 0;
let failed = 0;

const assert = (condition, message) => {
  if (condition) {
    log(`✅ ${message}`, 'green');
    passed++;
  } else {
    log(`❌ ${message}`, 'red');
    failed++;
  }
};

try {
  // Import the prompts library
  const claudePromptsLib = await import('../src/lib/prompts/claude.mjs');
  const { buildSystemPrompt } = claudePromptsLib;

  // Test 1: Verify system prompt WITHOUT --prompt-explore-sub-agent
  log('\n1️⃣  Testing system prompt without --prompt-explore-sub-agent...', 'yellow');
  const promptWithoutOption = buildSystemPrompt({
    owner: 'test-owner',
    repo: 'test-repo',
    issueNumber: 123,
    prNumber: 456,
    branchName: 'test-branch',
    argv: {
      promptExploreSubAgent: false,
    },
  });

  assert(!promptWithoutOption.includes('use the Task tool with subagent_type=Explore'), 'System prompt does NOT include Explore sub-agent guidance when option is disabled');

  assert(promptWithoutOption.includes('When you need repo context'), 'System prompt includes basic guidance');

  // Test 2: Verify system prompt WITH --prompt-explore-sub-agent
  log('\n2️⃣  Testing system prompt with --prompt-explore-sub-agent...', 'yellow');
  const promptWithOption = buildSystemPrompt({
    owner: 'test-owner',
    repo: 'test-repo',
    issueNumber: 123,
    prNumber: 456,
    branchName: 'test-branch',
    argv: {
      promptExploreSubAgent: true,
    },
  });

  assert(promptWithOption.includes('use the Task tool with subagent_type=Explore'), 'System prompt includes Explore sub-agent guidance when option is enabled');

  assert(promptWithOption.includes('thoroughly explore the codebase'), 'System prompt includes codebase exploration instruction');

  assert(promptWithOption.includes('When you need to learn something about the codebase structure'), 'System prompt includes when-clause for Explore usage');

  // Test 3: Verify the option is defined in SOLVE_OPTION_DEFINITIONS.
  // The description was generalised from "Encourage Claude to use Explore
  // sub-agent" when Codex support was added (commit ab443153d).
  log('\n3️⃣  Testing solve option definition...', 'yellow');
  const { SOLVE_OPTION_DEFINITIONS } = await import('../src/lib/cli/solve/config.mjs');
  const solveOption = SOLVE_OPTION_DEFINITIONS['prompt-explore-sub-agent'];

  assert(solveOption?.type === 'boolean', 'SOLVE_OPTION_DEFINITIONS defines --prompt-explore-sub-agent as a boolean option');

  assert(typeof solveOption?.description === 'string' && solveOption.description.includes('Explore-style sub-agent') && solveOption.description.includes('--tool claude') && solveOption.description.includes('--tool codex'), 'solve option description mentions Explore sub-agent and supported tools');

  assert(solveOption?.default === false, 'solve option defaults to false');

  // Test 4: Verify hive accepts the option. Since issue #1209 (commit 52cef77e4)
  // lib/cli/hive/config.mjs registers every solve passthrough option in a loop
  // instead of defining each one by hand.
  log('\n4️⃣  Testing hive configuration...', 'yellow');
  const { default: yargs } = await import('yargs');
  const { createYargsConfig, getSolvePassthroughOptionNames } = await import('../src/lib/cli/hive/config.mjs');
  const passthroughNames = getSolvePassthroughOptionNames();

  assert(passthroughNames.includes('prompt-explore-sub-agent'), 'hive treats --prompt-explore-sub-agent as a solve passthrough option');

  const hiveEnabled = createYargsConfig(yargs(['https://github.com/test-owner/test-repo', '--prompt-explore-sub-agent'])).parse();
  const hiveDefault = createYargsConfig(yargs(['https://github.com/test-owner/test-repo'])).parse();

  assert(hiveEnabled.promptExploreSubAgent === true, 'hive parses --prompt-explore-sub-agent');

  assert(hiveDefault.promptExploreSubAgent === false, 'hive defaults --prompt-explore-sub-agent to false');

  // Test 5: Verify hive forwards the option to solve. Since issue #1209 hive.mjs
  // forwards passthrough options generically via buildArgsFromParsedArgv
  // (lib/cli/option-forwarding.mjs, issue #3190).
  log('\n5️⃣  Testing hive forwards option to solve...', 'yellow');
  const { readFileSync } = await import('fs');
  const hiveContent = readFileSync(join(__dirname, '../src/cli/hive.mjs'), 'utf-8');

  assert(hiveContent.includes('buildArgsFromParsedArgv({ argv, definitions: SOLVE_OPTION_DEFINITIONS, optionNames: getSolvePassthroughOptionNames()'), 'hive.mjs forwards solve passthrough options with buildArgsFromParsedArgv');

  const { buildArgsFromParsedArgv } = await import('../src/lib/cli/option-forwarding.mjs');
  const forwardedEnabled = buildArgsFromParsedArgv({ argv: hiveEnabled, definitions: SOLVE_OPTION_DEFINITIONS, optionNames: passthroughNames });
  const forwardedDefault = buildArgsFromParsedArgv({ argv: hiveDefault, definitions: SOLVE_OPTION_DEFINITIONS, optionNames: passthroughNames });

  assert(forwardedEnabled.includes('--prompt-explore-sub-agent'), 'hive forwards --prompt-explore-sub-agent flag to solve when enabled');

  assert(!forwardedDefault.some(arg => arg.includes('prompt-explore-sub-agent')), 'hive does not forward the flag when it is left at its default');
} catch (error) {
  log(`\n❌ Test error: ${error.message}`, 'red');
  log(error.stack, 'red');
  failed++;
}

// Summary
log('\n' + '─'.repeat(60), 'blue');
log(`📊 Test Summary: ${testName}`, 'blue');
log(`   ✅ Passed: ${passed}`, passed > 0 ? 'green' : 'reset');
log(`   ❌ Failed: ${failed}`, failed > 0 ? 'red' : 'reset');
log('─'.repeat(60), 'blue');

if (failed > 0) {
  log(`\n❌ ${testName} FAILED\n`, 'red');
  process.exit(1);
} else {
  log(`\n✅ ${testName} PASSED\n`, 'green');
  process.exit(0);
}
