/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { resolvePullRequestUrlForSession } from '../src/lib/sessions/monitor/pull-request.mjs';
import { remainingDelivery, reconcileDeliveries } from '../src/lib/sessions/monitor/delivery.mjs';
import { observeMemory, publishMemoryReports } from '../src/lib/sessions/memory-report.mjs';
import { taskLink } from '../src/lib/sessions/task-target.mjs';

const repo = 'https://github.com/owner/repo';
const target = repo + '/pull/265';
const session = () => ({ command: 'fix', sessionId: 'session', executionUuid: 'exec', url: repo, urlContext: taskLink(repo), messageThreadId: 66, chatId: -42, messageId: 23 });

test('a known PR survives missing issue discovery on a repository task, without trusting another repository', async () => {
  const info = session();
  assert.equal(await resolvePullRequestUrlForSession({ ...info, resolvedPullRequestUrl: target }), target);
  assert.equal(await resolvePullRequestUrlForSession({ ...info, livePullRequest: { shownUrl: target } }), target);
  assert.equal(await resolvePullRequestUrlForSession({ ...info, resolvedPullRequestUrl: target.replace('owner', 'other') }), null);
});

test('a delayed /fix log after teardown still resolves the original target and posts warning before confirmed restart once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const info = { ...session(), logPath: join(dir, 'log') };
  const item = observeMemory(info, { cgroupMemory: { oomKills: 1 } }, { exitCode: 137 });
  item.startedAt = '2026-12-28T20:09:52Z';
  item.interrupted = true;
  const store = createSessionStore({ dir }).deliveries;
  await store.persist('session', remainingDelivery(info), { confirm: true });
  const messages = [];
  const opts = {
    onError: assert.fail,
    resolveTarget: resolvePullRequestUrlForSession,
    options: {
      publish: async ({ pullRequestUrl, body }) => {
        assert.equal(pullRequestUrl, target);
        messages.push(body);
        return { posted: true, url: target + '#issuecomment-' + messages.length };
      },
    },
  };
  await reconcileDeliveries(store, opts);
  assert.equal(messages.length, 0);
  await store.flush();
  const pending = createSessionStore({ dir }).deliveries;
  assert.equal((await pending.load())[0].sessionInfo.messageThreadId, 66);
  await writeFile(info.logPath, '[STDOUT] PR URL: https://github.com/other/repo/pull/22\n{"text":"PR URL: ' + repo + '/pull/44"}\n[STDOUT] PR URL: ' + target + '\n');
  await reconcileDeliveries(pending, opts);
  await pending.flush();
  await reconcileDeliveries(pending, opts);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /interrupted/);
  assert.match(messages[1], /Automatically resumed.*issuecomment-1/);
  assert.deepEqual(await pending.load(), []);
});

test('surviving process loss has one warning, delta per observation, and no launch or heartbeat posts', async () => {
  const info = { ...session(), resolvedPullRequestUrl: target };
  const events = [];
  const notices = [];
  const settings = {
    publish: async ({ body, commentUrl }) => {
      notices.push({ body, commentUrl });
      return { posted: true, url: target + '#issuecomment-1' };
    },
  };
  for (const oomKills of [1, 1, 2, 2]) {
    observeMemory(info, { cgroupMemory: { oomKills } }, { running: true, logEvent: (_, data) => events.push(data) });
    await publishMemoryReports(info, settings);
  }
  observeMemory(info, { cgroupMemory: { oomKills: 2 } }, { exitCode: 0 });
  await publishMemoryReports(info, settings);
  assert.deepEqual(
    events.map(e => e.newKills),
    [1, 1]
  );
  assert.equal(notices.length, 3);
  assert.equal(notices.filter(n => !n.commentUrl).length, 1);
  assert.match(notices[2].body, /finished successfully/);
  assert.doesNotMatch(JSON.stringify(notices), /resumed|terminated the main/);
});

test('lost lifecycle create acknowledgement survives restart and only edits its own receipt in the original topic', async () => {
  const { reportRecoveryLifecycle } = await import('../src/lib/sessions/recovery-lifecycle.mjs');
  let info = { ...session(), url: target, urlContext: taskLink(target), startTime: new Date(), killRecoveryResumed: true, killRecoveryAttempts: 1, messageId: undefined };
  let saved;
  let creates = 0,
    edits = 0;
  const sends = [];
  const targets = [];
  const bot = {
    telegram: {
      sendMessage: async (...args) => sends.push(args),
      editMessageText: async (chat, id) => {
        targets.push([chat, id]);
        throw Object.assign(new Error('message is not modified'), { response: { error_code: 400 } });
      },
    },
  };
  const options = {
    runCommand: async (_, args) => {
      if (args[0] === 'pr') {
        creates++;
        assert.ok(saved.recoveryNotices[0].submitted);
        return { code: 1, stderr: 'connection reset' };
      }
      if (args[1] === 'user') return { code: 0, stdout: '42' };
      if (args.includes('--paginate')) {
        assert.ok(args.at(-1).includes(saved.recoveryNotices[0].receipt));
        return { code: 0, stdout: '77' };
      }
      assert.equal(args[1], 'repos/owner/repo/issues/comments/77');
      edits++;
      return { code: 0, stdout: target + '#issuecomment-77' };
    },
  };
  const report = () =>
    reportRecoveryLifecycle({
      bot,
      sessionName: 'session',
      sessionInfo: info,
      persist: () => {
        saved = globalThis.structuredClone(info);
      },
      options,
    });
  await report();
  assert.equal(saved.messageId, undefined);
  assert.deepEqual(targets, []);
  // Simulate the original card becoming available on restart.
  // An absent ID may never cause a new send to replace it.
  info = { ...globalThis.structuredClone(saved), messageId: 20 };
  await report();
  await report();
  assert.equal(info.messageId, 20);
  assert.equal(info.messageThreadId, 66);
  assert.deepEqual(targets, [[-42, 20]]);
  assert.deepEqual(sends, []);
  assert.equal(creates, 1);
  assert.equal(edits, 1);
  assert.equal(info.recoveryLifecycle.commentUrl, target + '#issuecomment-77');
  assert.deepEqual(info.recoveryNotices, []);
});

test('edit history distinguishes a schedule from a later restart claim and rejects incomplete or changing pages', async () => {
  const { describeHistory } = await import('../experiments/issue-4461/recovery-history.mjs');
  const createdAt = '2026-12-28T18:13:08Z';
  const lastEditedAt = '2026-12-28T23:23:13Z';
  const original = { id: '1', editedAt: createdAt, diff: '<!-- hive-mind:recovery-lifecycle -->\n⏳ Recovery scheduled (attempt 3)\nOriginal solve / container exit: 137\nPrivate marker' };
  const later = { id: '2', editedAt: lastEditedAt, diff: '<!-- hive-mind:recovery-lifecycle -->\n⚠️ Working session restarted automatically (recovery 3/5).' };
  const page = (revision, hasNextPage) => ({ data: { node: { createdAt, lastEditedAt, userContentEdits: { totalCount: 2, pageInfo: { hasNextPage }, nodes: [revision] } } } });
  const first = page(later, true);
  const last = page(original, false);
  assert.deepEqual(describeHistory([first, last]), { createdAt, lastEditedAt, revisionsReturned: 2, scheduledAttempt: 3, recordedExit137: true, nextVisibleRevision: lastEditedAt, earliestVisibleRestartClaim: lastEditedAt });
  assert.throws(() => describeHistory([first]), /Incomplete/);
  assert.throws(() => describeHistory([first, page(later, false)]), /repeated/);
  assert.throws(() => describeHistory([first, page({ ...original, deletedAt: lastEditedAt }, false)]), /Unavailable/);
  assert.throws(() => describeHistory([first, page({ ...original, editedAt: lastEditedAt }, false)]), /Ambiguous/);
  last.data.node.lastEditedAt = createdAt;
  assert.throws(() => describeHistory([first, last]), /changing/);
});
