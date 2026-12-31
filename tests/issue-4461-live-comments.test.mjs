/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBidirectionalHandler } from '../src/lib/github/comments/bidirectional-interactive.mjs';

const ok = comments => ({ code: 0, stdout: JSON.stringify([comments]) });
const comment = (id, login = 'other') => ({ id, created_at: new Date().toISOString(), user: { login }, body: 'Feedback ' + id });
function monitor(t, probe, extra = {}) {
  const handler = createBidirectionalHandler({ owner: 'org', repo: 'repo', prNumber: 3, $: () => (strings, path) => probe(path ?? strings.join('')), log: async () => {}, ...extra });
  t.after(() => handler.stopMonitoring());
  return handler;
}

test('a failed identity read cannot admit own comments and is retried on the next poll', async t => {
  let ready = false;
  const handler = monitor(t, path => (path.includes('api user') ? { code: ready ? 0 : 1, stdout: ready ? 'me' : '' } : ok([comment(1, 'me'), comment(2)])), { excludeOwnComments: true });
  await handler.startMonitoring();
  assert.equal(handler.getFeedbackCount(), 0);
  ready = true;
  await handler._internal.checkForNewComments();
  assert.deepEqual(
    handler.getAllQueuedFeedback().map(item => item.id),
    [2]
  );
});

test('ignore partial pages, retain independent inline feedback and retry a conversation with the same numeric id', async t => {
  let ready = false;
  const handler = monitor(t, path => {
    if (path.includes('/pulls/')) return ok([{ ...comment(7), pull_request_review_id: 23, body: 'inline' }]);
    return { ...ok([comment(7)]), code: ready ? 0 : 1, stderr: 'private error' };
  });
  await handler.startMonitoring();
  assert.deepEqual(
    handler.getAllQueuedFeedback().map(item => item.body),
    ['inline']
  );
  ready = true;
  await Promise.all([handler._internal.checkForNewComments(), handler._internal.checkForNewComments()]);
  assert.deepEqual(
    handler.getAllQueuedFeedback().map(item => item.body),
    ['inline', 'Feedback 7']
  );
});

test('a delayed initial poll cannot deliver or restart the timer after stop', async t => {
  const gate = Promise.withResolvers();
  const handler = monitor(t, () => gate.promise);
  const started = handler.startMonitoring();
  await handler.stopMonitoring();
  gate.resolve(ok([comment(3)]));
  await started;
  assert.equal(handler.getFeedbackCount(), 0);
});

test('an inaccessible baseline never feeds old conversation history into live input', async t => {
  let ready = false;
  const logs = [];
  const handler = monitor(
    t,
    path => {
      if (path.includes('/pulls/')) return ok([]);
      if (!ready) return { code: 1, stderr: 'private failure', stdout: '[]' };
      return ok([{ ...comment(1), created_at: '2020-01-01T00:00:00Z' }, comment(2)]);
    },
    { log: async text => logs.push(text) }
  );
  await handler.initializeFromCurrentComments();
  assert.deepEqual(handler.getState().unreadableSources, ['pull request conversation']);
  ready = true;
  await handler.startMonitoring();
  assert.deepEqual(handler.getState().unreadableSources, []);
  assert.deepEqual(
    handler.getAllQueuedFeedback().map(item => item.id),
    [2]
  );
  assert.doesNotMatch(logs.join(' '), /private/);
});

test('a full queue defers an item until space becomes available', async t => {
  const entries = Array.from({ length: 51 }, (_, i) => comment(i + 1));
  const handler = monitor(t, () => ok(entries));
  await handler.startMonitoring();
  assert.equal(handler.getFeedbackCount(), 50);
  const delivered = handler.popFeedback();
  await handler._internal.checkForNewComments();
  assert.equal(new Set([delivered, ...handler.getAllQueuedFeedback()].map(item => item.id)).size, 51);
});

test('live feedback uses distinct bounded probes and aborts outstanding reads when stopped', async t => {
  const reads = [];
  const handler = monitor(t, () => {}, {
    streamStatusToInput: true,
    $: options => strings => {
      reads.push(options);
      return strings.join('').includes('--jq') ? { code: 0, stdout: '{"title":"one","body":null}' } : ok([]);
    },
  });
  await handler.startMonitoring();
  assert.ok(reads.length >= 3);
  for (const options of reads) {
    assert.equal(options.mirror, false);
    assert.equal(options.signal?.aborted, false);
  }
  assert.equal(new Set(reads.map(item => item.signal)).size, reads.length);
  await handler.stopMonitoring();
  assert.ok(reads.every(item => item.signal.aborted));
  await handler.startMonitoring();
  assert.equal(reads.at(-1).signal.aborted, false);
});

test('overlapping status ticks share a read and discard late metadata on stop', async t => {
  const pending = Promise.withResolvers();
  let metadata = 0;
  const handler = monitor(t, () => {}, {
    streamStatusToInput: true,
    $: () => strings => {
      if (!strings.join('').includes('--jq')) return ok([]);
      if (++metadata === 1) return { code: 0, stdout: '{"title":"one","body":null}' };
      return pending.promise;
    },
  });
  await handler.startMonitoring();
  const frames = [];
  handler.attachToolStdin({ write: frame => frames.push(frame) });
  const checks = [handler.checkForStatusChanges(), handler.checkForStatusChanges()];
  await handler.stopMonitoring();
  pending.resolve({ code: 0, stdout: '{"title":"two","body":null}' });
  await Promise.all(checks);
  assert.equal(metadata, 2);
  assert.deepEqual(frames, []);
});

test('same-number GitLab issue and merge request have independent conversation reads', async t => {
  const { withTarget } = await import('../src/lib/git-hosting/context.mjs');
  await withTarget({ provider: 'gitlab' }, async () => {
    const handler = monitor(t, path => ok(path.includes('/issues/') ? [comment(1)] : []), { issueNumber: 3 });
    await handler.startMonitoring();
    assert.deepEqual(
      handler.getAllQueuedFeedback().map(row => row.id),
      [1]
    );
  });
});
