/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAuthStatusMessage, formatAuthLoginMessage, runAuthCommand, isAuthOperator } from '../src/lib/telegram/commands/telegram-auth-command.mjs';
import { registerTokensCommand } from '../src/lib/telegram/commands/telegram-tokens-command.mjs';
import { registerLanguageCommand } from '../src/lib/telegram/commands/telegram-language-command.mjs';
import { registerModelsCommand } from '../src/lib/telegram/commands/telegram-models-command.mjs';
import { reportInteractiveLeak, registerLeakNotifier, clearLeakNotifierForTests } from '../src/lib/telegram/leak-notifier.mjs';
import { initializeTelegramContainerResourceLimits } from '../src/lib/telegram/container-resource-limits.mjs';

test('interrupted auth status and missing login capture do not imply success', () => {
  assert.match(formatAuthStatusMessage('gh', { code: 0, signal: 'SIGTERM' }), /^ERROR/);
  assert.doesNotMatch(formatAuthLoginMessage('gh', { code: null, error: 'failed' }), /started|cancelled locally/);
});
test('auth reports bounded output and verifies cancellation', async () => {
  const output = await runAuthCommand(process.execPath, ['-e', "console.log('a'.repeat(80))"], { outputLimit: 20 });
  assert.equal(output.stdout.length, 20);
  assert.equal(output.truncated, true);
  const login = await runAuthCommand(process.execPath, ['-e', "console.log('Code: ABCD-1234');setTimeout(()=>{},1000)"], { mode: 'login' });
  assert.equal(login.cancelled, true);
  assert.ok(login.signal);
});
test('mismatched creator response cannot authorize a credential command', async () => {
  const telegram = { getChatMember: async () => ({ status: 'creator', user: { id: 99 } }) };
  let handler,
    read = false;
  registerTokensCommand(
    {
      command: (_, h) => {
        handler = h;
      },
    },
    {
      allowedChats: [-1],
      fetchTokens: async () => {
        read = true;
        return [];
      },
    }
  );
  await handler({ chat: { type: 'private' }, from: { id: 12 }, telegram, reply: async () => {} });
  assert.equal(read, false);
  assert.equal(await isAuthOperator({ telegram, userId: 12, allowedChatIds: [-1] }), false);
});
test('language without a user cannot acknowledge an override', async () => {
  let handler,
    called = false;
  registerLanguageCommand({
    command: (_, h) => {
      handler = h;
    },
  });
  await handler({
    message: { text: '/language en', message_id: 1 },
    reply: async () => {
      called = true;
    },
  });
  assert.equal(called, false);
});
const ctx = { chat: { type: 'group', id: -100 }, from: { id: 3 }, message: { text: '/models codex', message_id: 1 } };
test('await authorization and keep catalogue available after refresh rejection', async () => {
  let allowed = false,
    reads = 0;
  const replies = [];
  const { handleModelsCommand } = registerModelsCommand(
    { command() {} },
    {
      isTopicAuthorized: async () => allowed,
      safeReply: async (_, text) => replies.push(text),
      freshness: async () => {
        throw Error('canary');
      },
      loadCatalogue: async () => {
        reads++;
        return {};
      },
    }
  );
  await handleModelsCommand(ctx);
  assert.equal(reads, 0);
  allowed = true;
  await handleModelsCommand(ctx);
  assert.equal(reads, 1);
  assert.doesNotMatch(replies.join(), /canary/);
});
test('a failed Telegram send is not replayed as a failed catalogue read', async () => {
  let sends = 0;
  const { handleModelsCommand } = registerModelsCommand(
    { command() {} },
    {
      isChatAuthorized: () => true,
      safeReply: async () => {
        sends++;
        throw Error('reset');
      },
      freshness: async () => ({ status: 'disabled' }),
      loadCatalogue: async () => ({}),
    }
  );
  await assert.rejects(handleModelsCommand(ctx), /reset/);
  assert.equal(sends, 1);
});
test('notifier receives only token identifiers and never logs thrown payloads', async t => {
  t.after(clearLeakNotifierForTests);
  const observed = [];
  registerLeakNotifier(async event => {
    observed.push(JSON.stringify(event));
    throw Error('canary');
  });
  await reportInteractiveLeak({ owner: 'o', repo: 'r', tokenHits: [{ name: 'KEY', source: 'env', value: 'canary' }], log: message => observed.push(message) });
  assert.match(observed.join(), /KEY/);
  assert.doesNotMatch(observed.join(), /canary/);
});
test('invalid host Docker limits explicitly fail startup', () => {
  let code;
  initializeTelegramContainerResourceLimits({ containerMemory: '100M' }, 'screen', {
    logError: () => {},
    exit: c => {
      code = c;
    },
  });
  assert.equal(code, 1);
});
