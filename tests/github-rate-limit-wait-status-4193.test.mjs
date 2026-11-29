#!/usr/bin/env node
/**
 * Issue #4193: a command that waits for spent GitHub API limits must say so in
 * the chat, and continue on its own after the reset.
 *
 * Covers:
 *   - GraphQL's "API rate limit already exceeded" wording counts as a rate limit
 *     (before, it was not retried at all);
 *   - the retry wrappers report each wait to the observers of the calling command,
 *     and only to them;
 *   - the Telegram reporter posts one wait message, keeps it up to date and turns
 *     it into the command's answer.
 *
 * Run with: node tests/github-rate-limit-wait-status-4193.test.mjs
 */

import assert from 'node:assert/strict';

import { isRateLimitError, ghWithRateLimitRetry } from '../src/github-rate-limit.lib.mjs';
import { limitReset } from '../src/config.lib.mjs';
import { notifyGitHubRateLimitWait, withGitHubRateLimitWaitObserver, withoutGitHubRateLimitWaitObservers, hasGitHubRateLimitWaitObserver, sleepThroughGitHubRateLimitWait } from '../src/github-rate-limit-wait-observer.lib.mjs';
import { createGitHubLimitStatusReporter, formatGitHubLimitWaitMessage, formatUtcMinute, runWithGitHubLimitStatus, getGitHubLimitStatus, replyAfterGitHubChecks, runAfterGitHubChecks } from '../src/telegram-github-limit-status.lib.mjs';
import { initI18n, preloadAllLocales } from '../src/i18n.lib.mjs';

await initI18n?.();
await preloadAllLocales?.();

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`✅ ${name}`);
    passed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   ${error.stack || error.message}`);
    failed++;
  }
};

const withShortWaits = async fn => {
  const original = { bufferMs: limitReset.bufferMs, jitterMs: limitReset.jitterMs };
  limitReset.bufferMs = 5;
  limitReset.jitterMs = 0;
  try {
    return await fn();
  } finally {
    Object.assign(limitReset, original);
  }
};

const pastReset = () => Math.floor((Date.now() - 60_000) / 1000);

console.log('\n📋 rate-limit detection\n');

await test('GraphQL "API rate limit already exceeded" is a rate limit', () => {
  // The exact text `gh` printed in the report of issue #4193.
  const error = new Error('Command failed: gh api graphql\nGraphQL: API rate limit already exceeded for user ID 1234567.');
  assert.equal(isRateLimitError(error), true);
});

await test('GraphQL RATE_LIMITED error type is a rate limit', () => {
  assert.equal(isRateLimitError({ stderr: '{"errors":[{"type":"RATE_LIMITED","message":"limit"}]}' }), true);
  assert.equal(isRateLimitError({ stderr: '{"errors": [{"type": "RATE_LIMITED"}]}' }), true);
});

await test('unrelated failures are still not rate limits', () => {
  assert.equal(isRateLimitError(new Error('HTTP 404: Not Found')), false);
  assert.equal(isRateLimitError(new Error('GraphQL: Could not resolve to a Repository')), false);
});

console.log('\n📋 wait observer\n');

await test('nothing is notified outside an observed scope', async () => {
  assert.equal(hasGitHubRateLimitWaitObserver(), false);
  assert.equal(await notifyGitHubRateLimitWait({ phase: 'waiting', label: 'x' }), 0);
});

await test('concurrent commands each see only their own waits', async () => {
  const seenA = [];
  const seenB = [];
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  await Promise.all([
    withGitHubRateLimitWaitObserver(
      event => seenA.push(event.label),
      async () => {
        await tick();
        await notifyGitHubRateLimitWait({ phase: 'waiting', label: 'A' });
      }
    ),
    withGitHubRateLimitWaitObserver(
      event => seenB.push(event.label),
      async () => {
        await notifyGitHubRateLimitWait({ phase: 'waiting', label: 'B' });
        await tick();
      }
    ),
  ]);
  assert.deepEqual(seenA, ['A']);
  assert.deepEqual(seenB, ['B']);
});

await test('nested scopes stack; withoutGitHubRateLimitWaitObservers leaves them', async () => {
  const outer = [];
  const inner = [];
  await withGitHubRateLimitWaitObserver(
    event => outer.push(event.label),
    () =>
      withGitHubRateLimitWaitObserver(
        event => inner.push(event.label),
        async () => {
          await notifyGitHubRateLimitWait({ phase: 'waiting', label: 'both' });
          await withoutGitHubRateLimitWaitObservers(() => notifyGitHubRateLimitWait({ phase: 'waiting', label: 'none' }));
        }
      )
  );
  assert.deepEqual(outer, ['both']);
  assert.deepEqual(inner, ['both']);
});

await test('a failing observer does not break the GitHub operation', async () => {
  const notified = await withGitHubRateLimitWaitObserver(
    () => {
      throw new Error('telegram is down');
    },
    () => notifyGitHubRateLimitWait({ phase: 'waiting', label: 'x' })
  );
  assert.equal(notified, 1);
});

await test('sleepThroughGitHubRateLimitWait reports waiting, sleeps, then reports resumed', async () => {
  const order = [];
  await withGitHubRateLimitWaitObserver(
    event => order.push(event.phase),
    () =>
      sleepThroughGitHubRateLimitWait({ label: 'x', waitMs: 7 }, async ms => {
        order.push(`sleep ${ms}`);
      })
  );
  assert.deepEqual(order, ['waiting', 'sleep 7', 'resumed']);
});

await test('ghWithRateLimitRetry reports its wait to the calling command', async () =>
  withShortWaits(async () => {
    const events = [];
    let calls = 0;
    const result = await withGitHubRateLimitWaitObserver(
      event => events.push(event),
      () =>
        ghWithRateLimitRetry(
          async () => {
            calls++;
            if (calls === 1) throw new Error(`HTTP 403\nX-RateLimit-Reset: ${pastReset()}\nGraphQL: API rate limit already exceeded for user ID 1.`);
            return 'ok';
          },
          { label: 'check repo o/r', maxAttempts: 3, log: () => {} }
        )
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 2, 'the GraphQL wording must be waited out and retried');
    assert.deepEqual(
      events.map(e => e.phase),
      ['waiting', 'resumed']
    );
    assert.equal(events[0].label, 'check repo o/r');
    assert.equal(events[0].attempt, 1);
    assert.equal(events[0].maxAttempts, 3);
    assert.ok(events[0].deadline instanceof Date);
    assert.ok(events[0].reset instanceof Date);
  }));

await test('ghRetry (shared budget, src/lib.mjs) reports its wait too', async () =>
  withShortWaits(async () => {
    const { ghRetry } = await import('../src/lib.mjs');
    const events = [];
    let calls = 0;
    const result = await withGitHubRateLimitWaitObserver(
      event => events.push(event.phase),
      () =>
        ghRetry(
          async () => {
            calls++;
            if (calls === 1) throw new Error(`X-RateLimit-Reset: ${pastReset()}\nAPI rate limit exceeded for user`);
            return 'ok';
          },
          { label: 'gh pr view', delay: 1 }
        )
    );
    assert.equal(result, 'ok');
    assert.deepEqual(events, ['waiting', 'resumed']);
  }));

// A `$` stub in command-stream's shape: `$(options)` returns a tag, a non-zero
// exit resolves `{ code, stdout, stderr }` instead of rejecting.
const stubDollar = replies => {
  const commands = [];
  const tag = (strings, ...values) => {
    if (!Array.isArray(strings)) return tag; // `$(QUIET_PROBE)`
    commands.push(strings.reduce((text, part, i) => text + part + (i < values.length ? values[i] : ''), ''));
    return Promise.resolve(replies[Math.min(commands.length - 1, replies.length - 1)]);
  };
  return { tag, commands };
};

await test('a quiet `$` fork probe waits out a rate limit instead of reading it as "no fork"', async () =>
  withShortWaits(async () => {
    const { wrapDollarWithGhRetry } = await import('../src/github-rate-limit.lib.mjs');
    const limited = { code: 1, stdout: '', stderr: `X-RateLimit-Reset: ${pastReset()}\nGraphQL: API rate limit already exceeded for user ID 1.` };
    const found = { code: 0, stdout: '{"name":"r"}', stderr: '' };
    const raw = stubDollar([limited, found]);
    const $ = wrapDollarWithGhRetry(raw.tag, { log: () => {} });
    const events = [];
    const result = await withGitHubRateLimitWaitObserver(
      event => events.push(event.phase),
      () => $({ mirror: false, capture: true })`gh repo view ${'me/r'} --json name`
    );
    assert.equal(result.code, 0, 'the probe answered after the reset');
    assert.equal(raw.commands.length, 2);
    assert.deepEqual(events, ['waiting', 'resumed']);
  }));

await test('root cause: with `2>/dev/null` the same rate limit is a silent "no fork"', async () =>
  withShortWaits(async () => {
    const { wrapDollarWithGhRetry } = await import('../src/github-rate-limit.lib.mjs');
    // What the shell leaves of the reply above once stderr goes to /dev/null.
    const raw = stubDollar([{ code: 1, stdout: '', stderr: '' }]);
    const $ = wrapDollarWithGhRetry(raw.tag, { log: () => {} });
    // gh-stderr-ok: reproduces the pre-fix call against a stub `$`
    const result = await $`gh repo view ${'me/r'} --json name 2>/dev/null`;
    assert.equal(result.code, 1);
    assert.equal(raw.commands.length, 1, 'nothing to recognise, so nothing waits and the caller sees "missing"');
  }));

console.log('\n📋 Telegram wait message\n');

const deadline = new Date('2026-11-29T16:25:30Z');
const reset = new Date('2026-11-29T16:15:00Z');
const waitEvent = { phase: 'waiting', label: 'check repo o/r', reset, deadline, waitMs: 1, attempt: 1, maxAttempts: 3 };

await test('formatUtcMinute uses UTC, never the host time zone', () => {
  assert.equal(formatUtcMinute(deadline), '2026-11-29 16:25 UTC');
  assert.equal(formatUtcMinute(null), null);
});

await test('the wait message names the target, the reset and the deadline', () => {
  const text = formatGitHubLimitWaitMessage(waitEvent, { subject: 'https://github.com/o/my_repo/issues/1', locale: 'en', now: deadline.getTime() - 20 * 60_000 });
  assert.match(text, /Waiting for GitHub API limits to reset/);
  assert.match(text, /my\\_repo/, 'the subject is escaped for Markdown');
  assert.match(text, /`check repo o\/r`/);
  assert.match(text, /16:15 UTC/);
  assert.match(text, /16:25 UTC/);
  assert.match(text, /~20 min/);
  assert.match(text, /no need to send it again/);
});

await test('every locale has the wait texts', () => {
  for (const locale of ['en', 'ru', 'zh', 'hi']) {
    for (const event of [waitEvent, { ...waitEvent, reset: null }, { ...waitEvent, phase: 'resumed' }]) {
      const text = formatGitHubLimitWaitMessage(event, { subject: 'o/r', locale, now: deadline.getTime() });
      assert.ok(!/telegram\.github|\{\{/.test(text), `${locale}: unresolved text ${text}`);
    }
  }
});

const fakeTelegram = ({ failEdits = false } = {}) => {
  const calls = [];
  let nextId = 100;
  const ctx = { chat: { id: -1 }, message: { message_id: 7 }, telegram: {} };
  const safeReply = async (_ctx, text, options) => {
    const message = { chat: { id: -1 }, message_id: nextId++ };
    calls.push({ type: 'reply', id: message.message_id, text, options });
    return message;
  };
  const safeEditMessageText = async (_telegram, chatId, messageId, _inline, text, options) => {
    calls.push({ type: 'edit', id: messageId, text, options });
    if (failEdits) throw new Error('message to edit not found');
    return true;
  };
  return { ctx, calls, safeReply, safeEditMessageText };
};

await test('the first wait posts a message; resume edits it; the answer replaces it', async () => {
  const tg = fakeTelegram();
  const reporter = createGitHubLimitStatusReporter({ ...tg, replyToMessageId: 7, locale: 'en', now: () => deadline.getTime() });
  reporter.setSubject('https://github.com/o/r/issues/1');
  await reporter.observer(waitEvent);
  await reporter.observer({ ...waitEvent, phase: 'resumed' });
  assert.equal(reporter.isShowingWait(), true);
  const answer = await reporter.reply('🚀 Starting', { reply_to_message_id: 7 });
  assert.deepEqual(
    tg.calls.map(c => `${c.type}:${c.id}`),
    ['reply:100', 'edit:100', 'edit:100']
  );
  assert.equal(tg.calls[0].options.reply_to_message_id, 7, 'the wait message answers the command');
  assert.match(tg.calls[0].text, /issues\/1/);
  assert.match(tg.calls[1].text, /GitHub API limits reset/);
  assert.equal(tg.calls[2].text, '🚀 Starting');
  assert.equal(tg.calls[2].options.reply_to_message_id, undefined, 'an edit has no reply target');
  assert.equal(answer.message_id, 100, 'the caller keeps updating the same message');
  assert.equal(reporter.isShowingWait(), false);
  assert.equal(reporter.waitCount(), 1);
  // A batch's next link answers with a fresh reply.
  await reporter.reply('📋 Queued');
  assert.equal(tg.calls.at(-1).type, 'reply');
});

await test('without a wait, the answer is a normal reply', async () => {
  const tg = fakeTelegram();
  const reporter = createGitHubLimitStatusReporter({ ...tg });
  const message = await reporter.reply('🚀 Starting', { reply_to_message_id: 7 });
  assert.deepEqual(
    tg.calls.map(c => c.type),
    ['reply']
  );
  assert.equal(message.message_id, 100);
});

await test('if the wait message cannot be edited, the answer is still sent', async () => {
  const tg = fakeTelegram({ failEdits: true });
  const reporter = createGitHubLimitStatusReporter({ ...tg });
  await reporter.observer(waitEvent);
  const message = await reporter.reply('🚀 Starting');
  assert.deepEqual(
    tg.calls.map(c => c.type),
    ['reply', 'edit', 'reply']
  );
  assert.equal(message.message_id, 101);
});

await test('an existing status message shows the wait and is not taken over', async () => {
  const tg = fakeTelegram();
  const statusMessage = { chat: { id: -1 }, message_id: 55 };
  const reporter = createGitHubLimitStatusReporter({ ...tg, existingMessage: statusMessage });
  await reporter.observer(waitEvent);
  await reporter.observer({ ...waitEvent, phase: 'resumed' });
  await reporter.reply('final');
  assert.deepEqual(
    tg.calls.map(c => `${c.type}:${c.id}`),
    ['edit:55', 'edit:55', 'reply:100']
  );
});

await test('runWithGitHubLimitStatus observes the handler and closes an unanswered wait message', async () => {
  const tg = fakeTelegram();
  const ctx = tg.ctx;
  await runWithGitHubLimitStatus(
    ctx,
    async c => {
      assert.equal(getGitHubLimitStatus(c), ctx.state.githubLimitStatus);
      await sleepThroughGitHubRateLimitWait(waitEvent, async () => {});
      // The handler answers some other way (or fails) instead of through the reporter.
    },
    { safeReply: tg.safeReply, safeEditMessageText: tg.safeEditMessageText, locale: 'en' }
  );
  assert.deepEqual(
    tg.calls.map(c => `${c.type}:${c.id}`),
    ['reply:100', 'edit:100', 'edit:100']
  );
  assert.equal(tg.calls[0].options.reply_to_message_id, 7);
  assert.match(tg.calls[2].text, /checks for .* are finished/);
});

await test('replyAfterGitHubChecks replaces the wait message; work handed off later is not observed', async () => {
  const tg = fakeTelegram();
  const ctx = tg.ctx;
  await runWithGitHubLimitStatus(
    ctx,
    async c => {
      await sleepThroughGitHubRateLimitWait(waitEvent, async () => {});
      const started = await replyAfterGitHubChecks(c, '🚀 Starting', { reply_to_message_id: 7 });
      assert.equal(started.message_id, 100);
      // The started session runs outside the command's scope: no new wait message.
      await runAfterGitHubChecks(() => sleepThroughGitHubRateLimitWait(waitEvent, async () => {}));
    },
    { safeReply: tg.safeReply, safeEditMessageText: tg.safeEditMessageText, locale: 'en' }
  );
  assert.deepEqual(
    tg.calls.map(c => `${c.type}:${c.id}`),
    ['reply:100', 'edit:100', 'edit:100']
  );
  assert.equal(tg.calls[2].text, '🚀 Starting');
});

await test('replyAfterGitHubChecks without a reporter is a plain reply', async () => {
  const tg = fakeTelegram();
  const message = await replyAfterGitHubChecks(tg.ctx, 'hi', {}, tg.safeReply);
  assert.equal(message.message_id, 100);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
