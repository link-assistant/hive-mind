#!/usr/bin/env node

/**
 * Regression tests for Telegram commands that put options before the URL.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1662
 */

import assert from 'assert/strict';
import { applySolveToolAlias, getFirstParsedPositionalArg, getSolveToolAliasFromText, moveArgumentToFront, parseArgsWithYargs, parseCommandArgs } from '../src/lib/telegram/solve/command.mjs';
import { createYargsConfig as createSolveYargsConfig } from '../src/lib/cli/solve/config.mjs';
import { createYargsConfig as createHiveYargsConfig } from '../src/lib/cli/hive/config.mjs';
import { resolveYargsFactory } from '../src/lib/cli/yargs-factory.mjs';
import { ensureUseM } from '../src/lib/runtime/modules/use-m-bootstrap.mjs';

const use = await ensureUseM();
const yargsModule = await use('yargs@17.7.2');
const yargs = resolveYargsFactory(yargsModule);

const issueUrl = 'https://github.com/konard/p-vs-np/issues/476';
const repoUrl = 'https://github.com/link-assistant/hive-mind';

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

await test('/codex accepts --model before issue URL', async () => {
  const parsedArgs = parseCommandArgs(`/codex --model gpt-5.4-mini ${issueUrl}`);
  const args = applySolveToolAlias(parsedArgs, getSolveToolAliasFromText('/codex'));
  const urlArg = await getFirstParsedPositionalArg(args, yargs, createSolveYargsConfig, ['issue-url']);
  const normalizedArgs = moveArgumentToFront(args, urlArg);

  assert.equal(urlArg, issueUrl);
  assert.deepEqual(normalizedArgs, [issueUrl, '--model', 'gpt-5.4-mini', '--tool', 'codex']);

  const argv = await parseArgsWithYargs(normalizedArgs, yargs, createSolveYargsConfig);
  assert.equal(argv['issue-url'], issueUrl);
  assert.equal(argv.model, 'gpt-5.4-mini');
  assert.equal(argv.tool, 'codex');
});

await test('/solve reply options without URL remain available for reply extraction', async () => {
  const args = parseCommandArgs('/solve --model opus');
  const urlArg = await getFirstParsedPositionalArg(args, yargs, createSolveYargsConfig, ['issue-url']);
  assert.equal(urlArg, null);
});

await test('/codex invalid --think reports each choice once after URL probing', async () => {
  const parsedArgs = parseCommandArgs(`/codex ${issueUrl} --think ma`);
  const args = applySolveToolAlias(parsedArgs, getSolveToolAliasFromText('/codex'));

  await getFirstParsedPositionalArg(args, yargs, createSolveYargsConfig, ['issue-url']);

  const normalizedArgs = moveArgumentToFront(args, issueUrl);
  await assert.rejects(
    () => parseArgsWithYargs(normalizedArgs, yargs, createSolveYargsConfig),
    error => {
      const message = error.message || String(error);
      // Issue #2038 vocabulary: invalid values report the canonical guidance once,
      // not once per URL-probing parse (issue #1662 regression guard).
      assert.match(message, /Invalid --think value: "ma"/);
      assert.equal((message.match(/Invalid --think value: "ma"/g) || []).length, 1);
      assert.match(message, /off, minimal, low, medium, high, xhigh, ultra, max/);
      return true;
    }
  );
});

await test('/hive accepts options before repository URL', async () => {
  const args = parseCommandArgs(`/hive --all-issues ${repoUrl}`);
  const urlArg = await getFirstParsedPositionalArg(args, yargs, createHiveYargsConfig, ['github-url']);
  const normalizedArgs = moveArgumentToFront(args, urlArg);

  assert.equal(urlArg, repoUrl);
  assert.deepEqual(normalizedArgs, [repoUrl, '--all-issues']);

  const argv = await parseArgsWithYargs(normalizedArgs, yargs, createHiveYargsConfig);
  assert.equal(argv['github-url'], repoUrl);
  assert.equal(argv.allIssues, true);
});

console.log(`\nTotal: ${passed + failed}, Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
