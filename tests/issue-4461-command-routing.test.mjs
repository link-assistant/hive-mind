/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOrganizeRequest, registerOrganizeCommand } from '../src/lib/telegram/commands/telegram-organize-command.mjs';
import { applySolveToolAlias, parseArgsWithYargs, parseCommandArgs } from '../src/lib/telegram/solve/command.mjs';
import { validateModelInArgs, getCommandTool, injectLanguageIfMissing } from '../src/lib/telegram/messages/telegram-command-args.mjs';
import { mergeArgsWithOverrides } from '../src/lib/cli/args-overrides.mjs';
import { extractIsolationFromArgs } from '../src/lib/telegram/isolation.mjs';
import { isForwardedOrReply } from '../src/lib/telegram/messages/telegram-message-filters.mjs';

test('overlapping argument probes leave stderr available to other tasks throughout', async () => {
  const write = process.stderr.write;
  const releases = [];
  function parser() {
    return {
      exitProcess() {
        return this;
      },
      showHelpOnFail() {
        return this;
      },
      fail() {
        return this;
      },
      parse() {
        return new Promise(resolve => releases.push(resolve));
      },
    };
  }
  const first = parseArgsWithYargs([], parser, p => p);
  const second = parseArgsWithYargs([], parser, p => p);
  const during = process.stderr.write;
  releases[0]({});
  await first;
  releases[1]({});
  await second;
  const after = process.stderr.write;
  if (after !== write) process.stderr.write = write;
  assert.equal(after, write);
  assert.equal(during, write);
});

const tail = ['--', '--tool', 'claude', '--isolation=docker', '--language=en', '--model=bogus', '--verbose'];
test('only the option prefix controls aliases, tool, isolation, model and locale', () => {
  const args = parseCommandArgs('/codex\u200burl --tool qwen ' + tail.join(' '));
  assert.deepEqual(applySolveToolAlias(args, 'codex'), ['url', '--tool', 'codex', ...tail]);
  assert.equal(getCommandTool(args), 'qwen');
  assert.deepEqual(extractIsolationFromArgs(args), { backend: null, filteredArgs: args });
  assert.deepEqual(injectLanguageIfMissing(args, 'de'), ['url', '--tool', 'qwen', '--language', 'de', ...tail]);
  assert.equal(validateModelInArgs(args, 'claude'), null);
});
test('operator overrides reach the parser while positional data remains intact', () => {
  assert.deepEqual(mergeArgsWithOverrides(['url', '--tool', 'qwen', ...tail], ['--tool', 'codex', '--verbose']), ['url', '--tool', 'codex', '--verbose', ...tail]);
});

test('organization cannot silently substitute defaults for an empty explicit option', () => {
  for (const flag of ['tool', 'model', 'think']) {
    assert.match(parseOrganizeRequest({ commandText: '/organize https://github.com/a/b --' + flag + '=' }).error, /requires a value/);
  }
});

test('organization status edits retain the original business and topic routing options', async () => {
  const route = { business_connection_id: 'acct', message_thread_id: 17 };
  const ctx = { chat: { id: 1 }, message: { message_id: 18, text: '/organize https://github.com/a/b', ...route } };
  const receipt = { ...route, message_id: 19, chat: ctx.chat, reply_to_message: ctx.message };
  let options;
  const { handleOrganizeCommand } = registerOrganizeCommand(
    { command() {} },
    {
      isOldMessage: () => false,
      isGroupChat: () => true,
      isTopicAuthorized: () => true,
      isChatStopped: () => false,
      safeReply: async () => receipt,
      safeEditMessageText: async (_ctx, _receipt, _text, extra) => {
        options = extra;
        return receipt;
      },
      organizeRepository: async () => {
        throw new Error('unavailable');
      },
    }
  );
  await handleOrganizeCommand(ctx);
  assert.deepEqual(options, route);
});

test('debugging a forwarded command cannot disclose message bodies or sender names', () => {
  const lines = [];
  const log = console.log;
  try {
    console.log = (...args) => lines.push(args.join(' '));
    const message = { reply_to_message: { message_id: 3, text: 'private-message' }, forward_origin: { type: 'user', sender_user: { first_name: 'private-name' } } };
    assert.equal(isForwardedOrReply({ message }, { verbose: true }), true);
  } finally {
    console.log = log;
  }
  assert.doesNotMatch(lines.join(' '), /private-/);
});

test('startup override checks keep diagnostics available while parsing', async () => {
  const { validateCommandOverrides } = await import('../src/lib/telegram/overrides-validation.mjs');
  const write = process.stderr.write;
  let during;
  const result = await validateCommandOverrides({
    overrides: [],
    yargs: () => ({
      exitProcess() {
        return this;
      },
      showHelpOnFail() {
        return this;
      },
      fail() {
        return this;
      },
      async parse() {
        during = process.stderr.write;
      },
    }),
    createYargsConfig: p => p,
    dummyUrl: 'url',
  });
  assert.equal(during, write);
  assert.deepEqual(result, { ok: true });
});

test('positional flags cannot redirect delegation or select a Formal AI sidecar', async () => {
  const { routing, normalizeRouting } = await import('../src/orchestrator/lib/options.mjs');
  const { getModelFromArgs } = await import('../src/lib/models/args.mjs');
  const args = ['url', '--', '--use-orchestrator=other', '--model', 'formal-ai'];
  assert.deepEqual(routing(args), { args, endpoint: undefined, mode: 'paced' });
  assert.deepEqual(normalizeRouting(['--use-orchestrator=local', ...args]), ['url', '--use-orchestrator=local', ...args.slice(1)]);
  assert.equal(getModelFromArgs(args), null);
});
