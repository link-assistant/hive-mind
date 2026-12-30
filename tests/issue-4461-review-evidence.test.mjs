/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { baseline, submitted, approved, runReviewer, discover } from '../src/lib/github/cli/review-evidence.mjs';

const head = 'a'.repeat(40);
const target = { owner: 'org', repo: 'project', type: 'pull', number: 3 };
const user = { id: 42, uuid: '{user}', login: 'person' };
const date = '2026-01-01T00:00:00Z';
for (const name of ['github', 'bitbucket', 'gitlab']) {
  test(name + ' requires fresh review evidence on the expected head by the authenticated account', async () => {
    const rows = [];
    const provider = { name, bb: name === 'bitbucket', gl: name === 'gitlab', getCurrentUser: async () => user, getPullRequest: async () => ({ headRefOid: head, number: 3 }), route: () => '/pr', comments: async () => rows, client: { list: async () => rows } };
    const before = await baseline(provider, target, head);
    const record = { id: 1, user, body: 'summary ' + before.marker, submitted_at: date, created_at: date, state: 'COMMENTED', commit_id: head };
    for (const change of [{ body: 'old' }, { user: { id: 43, uuid: 'other' } }, { id: null }, { created_at: null, submitted_at: null }, ...(name === 'github' ? [{ state: 'PENDING' }, { commit_id: 'b'.repeat(40) }] : [])]) {
      rows[0] = { ...record, ...change };
      await assert.rejects(submitted(provider, target, before), /unconfirmed/i);
    }
    rows[0] = record;
    await submitted(provider, target, before);
    provider.getPullRequest = async () => ({ headRefOid: 'b'.repeat(40), number: 3 });
    await assert.rejects(submitted(provider, target, before), /head/i);
    await assert.rejects(baseline(provider, target, head), /head/i);
  });
}
test('discovery does not silently drop denied repositories or ignore stale and superseded approvals', async () => {
  const rows = [{ user, state: 'APPROVED', commit_id: 'b'.repeat(40) }];
  const p = {
    name: 'github',
    route: () => '/pr',
    client: { list: async () => rows },
    listPullRequests: async () => {
      throw new Error('denied');
    },
  };
  await assert.rejects(discover(p, 'org', 'project', {}), /denied/);
  assert.equal(await approved(p, target, head), false);
  rows.push({ user, state: 'APPROVED', commit_id: head });
  assert.equal(await approved(p, target, head), true);
  rows.push({ user, state: 'CHANGES_REQUESTED', commit_id: head });
  assert.equal(await approved(p, target, head), false);
  p.client.list = async () => {
    throw new Error('denied');
  };
  await assert.rejects(approved(p, target, head), /denied/);
});
test('one invocation per review, including auto-approve, with no implicit success on lost exit', async () => {
  for (const code of [null, 1, 0]) {
    let count = 0;
    const spawn = (exe, args) => {
      count++;
      assert.equal(exe, process.execPath);
      assert.ok(existsSync(args[0]));
      assert.deepEqual(args.slice(1), ['url', '--model', 'opus', '--focus', 'a b', '--approve']);
      const child = new EventEmitter();
      globalThis.queueMicrotask(() => child.emit('close', code, null));
      return child;
    };
    const result = runReviewer('url', { autoApprove: true, focus: 'a b', model: 'opus' }, spawn);
    if (code === 0) await result;
    else await assert.rejects(result, /review.mjs/);
    assert.equal(count, 1);
  }
});

test('GitHub PR listings can ignore the label query. Check labels before enqueueing.', async () => {
  const pr = { number: 3, url: 'https://github.com/org/project/pull/3', labels: [{ name: 'Needs review' }] };
  const provider = { name: 'github', listPullRequests: async () => [pr, { ...pr, labels: [] }] };
  assert.deepEqual(await discover(provider, 'org', 'project', { reviewLabel: 'needs review' }), [pr]);
});
