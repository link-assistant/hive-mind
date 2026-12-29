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
