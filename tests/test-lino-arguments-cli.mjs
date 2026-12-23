#!/usr/bin/env node

/**
 * @hive-mind-test-suite default
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const releaseWorkflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

const CLI_ARGUMENT_SOURCES = ['src/cli/hive.mjs', 'src/lib/cli/solve/config.mjs', 'src/lib/cli/tasks/config.mjs', 'src/lib/github/cli/review.mjs', 'src/lib/agents/claude/configure-claude.mjs', 'src/cli/start-screen.mjs', 'src/lib/cli/hive/screens.mjs', 'src/cli/telegram-bot.mjs', 'src/memory-check.mjs', 'src/lib/github/cli/reviewers-hive.mjs', 'do.mjs'];
const DISALLOWED_DIRECT_YARGS_PATTERNS = ["use('yargs", 'use("yargs', 'resolveYargsFactory'];

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (error) {
    console.log(`FAIL: ${name}`);
    console.log(`  ${error.message}`);
    failed++;
  }
}

function getWorkflowJob(source, jobName) {
  const start = source.indexOf(`  ${jobName}:`);
  assert.notEqual(start, -1, `Missing workflow job: ${jobName}`);
  const tail = source.slice(start + 1);
  const nextJob = tail.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return nextJob === -1 ? source.slice(start) : source.slice(start, start + 1 + nextJob);
}

await test('package depends on lino-arguments', () => {
  // The adapter needs 0.4.x or later; the exact patch moves with every
  // dependency refresh (a hard-coded '^0.4.0' failed main after the '^0.4.1'
  // bump, issue #4025), so only the floor is checked here.
  const range = packageJson.dependencies?.['lino-arguments'];
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(range ?? '');
  assert.ok(match, `lino-arguments must be an exact version, got ${JSON.stringify(range)}`);
  const [major, minor] = match.slice(1).map(Number);
  assert.ok(major > 0 || minor >= 4, `lino-arguments ${range} is below the 0.4.0 floor`);
});

await test('CLI argument parsers route through lino-arguments adapter', async () => {
  const missing = [];
  const directYargs = [];
  for (const sourcePath of CLI_ARGUMENT_SOURCES) {
    const source = await readFile(new URL(`../${sourcePath}`, import.meta.url), 'utf8');
    if (!source.includes('/cli/arguments.mjs') && !(sourcePath.startsWith('src/lib/cli/') && source.includes("from '../arguments.mjs'")) && !source.includes('lino-arguments')) {
      missing.push(sourcePath);
    }
    if (DISALLOWED_DIRECT_YARGS_PATTERNS.some(pattern => source.includes(pattern))) {
      directYargs.push(sourcePath);
    }
  }

  assert.deepEqual(missing, []);
  assert.deepEqual(directYargs, []);
});

await test('memory-check CI installs package dependencies before CLI tests', () => {
  const memoryCheckJob = getWorkflowJob(releaseWorkflow, 'memory-check-linux');
  const installDependencies = memoryCheckJob.indexOf('- name: Install dependencies');
  const runTests = memoryCheckJob.indexOf('- name: Run memory-check tests');

  assert.notEqual(runTests, -1);
  assert.notEqual(installDependencies, -1);
  assert.ok(installDependencies < runTests);
});

console.log(`\nTotal: ${passed + failed}, Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
