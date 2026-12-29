/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runLookup } from '../src/lib/telegram/progress.mjs';
import { installTelegramFormattingFallback } from '../src/lib/telegram/messages/telegram-safe-reply.mjs';
import { installTelegramRateLimitTracker, TelegramRateLimitTracker } from '../src/lib/telegram/rate-limit.mjs';
import { createUpdateErrorHandler } from '../src/lib/telegram/update-error.mjs';
import { sanitizeCredentialText } from '../src/lib/logging/sanitize/credential-sanitization-core.mjs';
import { sanitizeForPublication } from '../src/lib/logging/sanitize/token-sanitization.mjs';

const endpoint = 'https://api.telegram.org/bot987654321:[REDACTED]/sendMessage';
const reset = (early = true) => Object.assign(new Error('request to ' + endpoint + ' failed, reason: ' + (early ? 'Client network socket disconnected before secure TLS connection was established' : 'socket hang up')), { name: 'FetchError', code: 'ECONNRESET' });
const refusal = (code, description) => Object.assign(new Error(description), { response: { error_code: code, description, parameters: { retry_after: 2 } } });

function fixture(failures, options = {}) {
  const calls = [];
  let now = 100000;
  const chat = { id: -123456789, type: 'supergroup' };
  const tracker = new TelegramRateLimitTracker({ now: () => now });
  const telegram = {
    async callApi(method, data, { signal }) {
      assert.equal(signal.aborted, false);
      calls.push({ method, data, now });
      const error = failures.shift();
      if (error) throw error;
      return { message_id: data.message_id || 17, chat, message_thread_id: 8, reply_to_message: { message_id: 12 } };
    },
    sendMessage(id, text, extra) {
      return this.callApi('sendMessage', { chat_id: id, text, ...extra });
    },
    editMessageText(id, msg, inline, text, extra) {
      return this.callApi('editMessageText', { chat_id: id, message_id: msg, text, ...extra });
    },
  };
  installTelegramRateLimitTracker(telegram, {
    tracker,
    sleep: async ms => {
      now += ms;
    },
    random: () => 0.5,
    ...options,
  });
  installTelegramFormattingFallback(telegram);
  const ctx = { telegram, chat, message: { message_id: 12, message_thread_id: 8, text: '/limits' }, reply: (text, extra) => telegram.sendMessage(chat.id, text, extra) };
  return { ctx, calls, tracker };
}

test('pre-TLS reset retries the progress write through admission, then edits one acknowledged receipt', async t => {
  const lines = [];
  for (const level of ['log', 'error', 'warn']) t.mock.method(console, level, (...args) => lines.push(args.join(' ')));
  const { ctx, calls } = fixture([reset()]);
  let local = 0;
  assert.equal(
    await runLookup(
      ctx,
      'limits',
      async () => {
        local++;
        return 'Local usage';
      },
      { verbose: true }
    ),
    true
  );
  assert.equal(local, 1);
  assert.deepEqual(
    calls.map(c => c.method),
    ['sendMessage', 'sendMessage', 'editMessageText']
  );
  assert.ok(calls[1].now - calls[0].now >= 125);
  assert.equal(calls[2].data.message_id, 17);
  assert.equal(calls[2].data.text, 'Local usage');
  assert.equal(lines.filter(line => line.includes(' → ')).length, 2);
  const diagnostics = lines.filter(l => l.startsWith('[telegram-delivery]')).map(l => JSON.parse(l.slice(l.indexOf('{'))));
  const first = diagnostics.find(row => row.code === 'ECONNRESET');
  assert.ok(first.correlation && first.elapsedMs >= 0);
  assert.ok(diagnostics.some(row => row.correlation === first.correlation && row.outcome === 'delivered' && row.attempt === 2));
  assert.doesNotMatch(lines.join(' '), /telegram\.org|987654321|123456789|Local usage/);
});

for (const [description, failures, methods] of [
  ['progress exhausted', [reset(), reset()], ['sendMessage', 'sendMessage', 'sendMessage']],
  ['progress response lost', [reset(false)], ['sendMessage', 'sendMessage']],
  ['placeholder deleted', [null, refusal(400, 'Bad Request: message to edit not found')], ['sendMessage', 'editMessageText', 'sendMessage']],
  ['edit never sent', [null, reset(), reset()], ['sendMessage', 'editMessageText', 'editMessageText', 'sendMessage']],
]) {
  test(description + ' delivers one result in the original topic and reply', async () => {
    const { ctx, calls } = fixture(failures);
    let remote = 0;
    assert.ok(
      await runLookup(ctx, 'limits', async () => {
        remote++;
        return 'Remote usage';
      })
    );
    assert.equal(remote, 1);
    assert.deepEqual(
      calls.map(c => c.method),
      methods
    );
    assert.deepEqual(calls.at(-1).data, { chat_id: ctx.chat.id, reply_to_message_id: 12, message_thread_id: 8, text: 'Remote usage', parse_mode: 'Markdown' });
  });
}

test('do not replay uncertain or refused final results, even when no response arrives', async () => {
  for (const error of [reset(false), refusal(403, 'Forbidden'), refusal(500, 'Server error')]) {
    const { ctx, calls } = fixture([null, error]);
    assert.equal(await runLookup(ctx, 'version', async () => 'Version'), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'editMessageText');
  }
  const { ctx, calls } = fixture([null, refusal(400, 'Bad Request: message is not modified')]);
  assert.equal(await runLookup(ctx, 'limits', async () => 'Current'), true);
  assert.equal(calls.length, 2);
});

test('retry_after, cancellation and finite write budgets apply before repeating a request', async () => {
  const { ctx, calls } = fixture([refusal(429, 'Too Many Requests: retry after 2')]);
  assert.ok(await runLookup(ctx, 'limits', async () => 'Limits'));
  assert.ok(calls[1].now - calls[0].now >= 2000);
  const controller = new AbortController();
  const stopped = fixture([reset()], { sleep: async () => controller.abort() });
  let lookups = 0;
  assert.equal(await runLookup(stopped.ctx, 'limits', async () => ++lookups, { signal: controller.signal }), false);
  assert.equal(stopped.calls.length, 1);
  assert.equal(lookups, 0);
  const limited = fixture([reset()], { networkRetryBudgetMs: 1 });
  await assert.rejects(limited.ctx.reply('x'), { code: 'ECONNRESET' });
  assert.equal(limited.calls.length, 1);
});

test('localize lookup failure, omit sensitive details in both error renderers and process the next update', async () => {
  const { ctx, calls } = fixture([]);
  ctx.from = { language_code: 'ru', id: 987654321 };
  assert.ok(
    await runLookup(ctx, 'limits', async () => {
      throw reset();
    })
  );
  assert.match(calls[1].data.text, /получить лимиты/);
  const output = [];
  const capture = (...args) => output.push(args);
  const handle = createUpdateErrorHandler({
    verbose: true,
    logger: { error: capture },
    reportError: capture,
    safeReply: async (_, text) => {
      capture(text);
      throw refusal(400, "Bad Request: can't parse entities");
    },
  });
  await handle(new Error(endpoint), {
    ...ctx,
    reply: async text => {
      capture(text);
      throw reset(false);
    },
  });
  assert.equal(output.flat().filter(x => typeof x === 'string' && x.includes('обработать запрос')).length, 2);
  output.push(sanitizeCredentialText(endpoint), await sanitizeForPublication(endpoint), calls);
  assert.doesNotMatch(JSON.stringify(output), /telegram\.org|987654321|REDACTED|Troubleshooting|parameters are correct/);
  assert.ok(await runLookup(ctx, 'version', async () => 'Next result'));
  assert.equal(calls.at(-1).data.text, 'Next result');
});
