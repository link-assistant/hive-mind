/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { beginAutoRestartBudget, consumeAutoRestartIteration, resetAutoRestartBudget, getAutoRestartIterationsUsed } from '../src/lib/automation/auto-restart-budget.mjs';
import { decideAutoResumeOnUncommittedChanges } from '../src/lib/automation/auto-resume-uncommitted.mjs';
import { handleBillingLimitBlocker, nextBillingBackoffSeconds } from '../src/lib/automation/billing-limit-stop.mjs';

test('restart claims cannot overdraw the shared budget', t => {
  t.after(resetAutoRestartBudget);
  beginAutoRestartBudget({ reset: true, maxIterations: 1 });
  assert.equal(consumeAutoRestartIteration(), 1);
  assert.throws(consumeAutoRestartIteration, /exhausted/);
  assert.equal(getAutoRestartIterationsUsed(), 1);
});

test('a partial model inventory cannot establish context headroom', () => {
  const good = { peakContextUsage: 10, modelInfo: { limit: { context: 100 } } };
  const decide = (other, subSessionSize, sessionId = 'one') => decideAutoResumeOnUncommittedChanges({ argv: { autoResumeOnUncommittedChanges: true, subSessionSize }, sessionId, tokenUsage: { modelUsage: { good, other } } });
  assert.equal(decide(good).resume, true);
  for (const other of [{}, { ...good, peakContextUsage: 0 }, { ...good, modelInfo: { limit: { context: Infinity } } }]) assert.equal(decide(other).reason, 'no_context_data');
  for (const size of ['bad', '0.001%']) assert.equal(decide(good, size).reason, 'no_context_data');
  for (const id of [' ', 42]) assert.equal(decide(good, undefined, id).reason, 'no_session_id');
});

test('billing stops when a notification or diagnostic fails and never assumes visibility', async () => {
  for (const receipt of [undefined, { ok: false, stderr: 'secret-canary' }, { ok: true, commentId: null }, { ok: true, commentId: '7' }]) {
    const logs = [];
    let request;
    const result = await handleBillingLimitBlocker({
      blocker: { details: ['build'] },
      getRepoVisibility: async () => ({}),
      log: async line => logs.push(line),
      formatAligned: (...args) => args.join(' '),
      postComment: async options => {
        request = options;
        return receipt;
      },
      reportError: async () => {
        throw new Error('secret-canary');
      },
    });
    assert.equal(result.stopped, true);
    assert.equal(request.verifyReceipt, true);
    assert.equal(
      logs.some(line => line.includes('Posted billing')),
      Boolean(receipt?.commentId)
    );
    assert.match(logs.join(' '), /visibility unknown/i);
    assert.doesNotMatch(logs.join(' '), /secret-canary/);
  }
  assert.equal(nextBillingBackoffSeconds(-5), 2);
});
