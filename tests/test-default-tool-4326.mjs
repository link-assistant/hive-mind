/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { getLinoYargsFactory } from '../src/cli-arguments.lib.mjs';
import { createYargsConfig as solve } from '../src/solve.config.lib.mjs';
import { createYargsConfig as hive } from '../src/hive.config.lib.mjs';
import { createYargsConfig as task } from '../src/task.config.lib.mjs';
import { parseArgsWithYargs } from '../src/telegram-solve-command.lib.mjs';
import { getCommandTool } from '../src/telegram-command-args.lib.mjs';
import { parseOrganizeRequest } from '../src/telegram-organize-command.lib.mjs';

for (const [args, expected] of [
  [[], 'codex'],
  [['--tool', 'claude'], 'claude'],
  [['--tool=agent'], 'agent'],
]) {
  assert.equal(getCommandTool(args), expected);
  assert.equal(parseOrganizeRequest({ commandText: ['https://github.com/owner/repo', ...args].join(' ') }).tool, expected);
  for (const configure of [solve, hive, task]) {
    const parsed = await parseArgsWithYargs(['https://github.com/owner/repo/issues/1', ...args], getLinoYargsFactory(), configure);
    assert.equal(parsed.tool, expected);
  }
}
