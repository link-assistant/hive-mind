/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { getLinoYargsFactory } from '../src/lib/cli/arguments.mjs';
import { createYargsConfig as solve } from '../src/lib/cli/solve/config.mjs';
import { createYargsConfig as hive } from '../src/lib/cli/hive/config.mjs';
import { createYargsConfig as task } from '../src/lib/cli/tasks/config.mjs';
import { parseArgsWithYargs } from '../src/lib/telegram/solve/command.mjs';
import { getCommandTool } from '../src/lib/telegram/messages/telegram-command-args.mjs';
import { parseOrganizeRequest } from '../src/lib/telegram/commands/telegram-organize-command.mjs';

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
