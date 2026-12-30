/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTarget, pullUrlFor, issueUrlFor } from '../src/lib/git-hosting/context.mjs';
import { extractMergeTargetUrlFromText, resolveMergeTargetItems } from '../src/lib/github/merge/targets.mjs';
import { getLinkedPRsFromTimeline, syncReadyTags, ensureReadyLabel, fetchReadyIssuesWithPRs, fetchReadyPullRequests } from '../src/lib/github/merge/merge.mjs';

const json = data => ({ stdout: JSON.stringify(data) });
const ready = [{ name: 'ready' }];
const fields = { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', title: 'Test', labels: ready };
const issue = () => ({ ...fields, number: 2, url: issueUrlFor('o', 'r', 2) });
const pull = (number = 4) => ({ ...fields, number, url: pullUrlFor('o', 'r', number), headRefName: 'topic', body: 'Fixes #2' });
const event = (overrides = {}) => ({ event: 'cross-referenced', source: { issue: { ...pull(), url: 'https://api.github.com/repos/o/r/issues/4', html_url: pull().url, state: 'open', pull_request: {}, ...overrides } } });

test('a replied link cannot select a suffix or nested path from an unrelated URL', () => {
  for (const text of ['https://evil.invalid/o/r/pull/4', 'notgithub.com/o/r/pull/4', 'https://invalid.test/?next=github.com/o/r/pull/4', 'o/r/issues/2abc']) assert.equal(extractMergeTargetUrlFromText(text).valid, false, text);
  assert.equal(extractMergeTargetUrlFromText('[link](https://github.com/o/r/pull/4)').valid, true);
});

for (const provider of ['github', 'gitlab', 'bitbucket']) {
  test(provider + ' merge targets require complete pages, exact identity and a current closing declaration', () =>
    withTarget({ provider }, async () => {
      const target = { mode: 'issue', owner: 'o', repo: 'r', issueNumber: 2 };
      const timeline = async args => {
        assert.deepEqual(args, ['api', 'repos/o/r/issues/2/timeline', '--paginate', '--slurp']);
        return json([
          [event({ html_url: pullUrlFor('foreign', 'r', 4) }), event({ body: 'Does not fix #2' })],
          [event(), event()],
        ]);
      };
      const resolve = pr => resolveMergeTargetItems(target, false, args => (args[0] === 'api' ? timeline(args) : json(pr)));
      assert.deepEqual(
        (await resolve(pull())).map(row => row.pr.number),
        [4]
      );
      for (const wrong of [pull(3), { ...pull(), state: 'CLOSED' }, { ...pull(), body: 'Related to #2' }, { ...pull(), url: pullUrlFor('o', 'other', 4) }]) await assert.rejects(resolve(wrong), /target|closing/);
      for (const malformed of [[], [[], { message: 'Forbidden' }], [[event({ number: 5 })]], [[{}]]])
        await assert.rejects(
          getLinkedPRsFromTimeline('o', 'r', 2, false, () => json(malformed)),
          /page|timeline/
        );
    })
  );
  test(provider + ' ready queue excludes mentions, examples and parent plans, and rejects incomplete lists', () =>
    withTarget({ provider }, async () => {
      const prs = [{ ...pull(1), body: 'Does not fix #2' }, { ...pull(3), body: '`Fixes #2`' }, { ...pull(5), headRefName: 'issue-1-aabbccddeeff' }, pull()];
      const run = args => {
        assert.equal(args.includes('--search'), false);
        assert.equal(args.at(-1), '1000000');
        return json(args[0] === 'issue' ? [issue()] : prs);
      };
      assert.deepEqual(
        (await fetchReadyIssuesWithPRs('o', 'r', false, run)).map(x => x.pr.number),
        [4]
      );
      for (const value of [{ message: 'Forbidden' }, [pull(), pull()], [{ ...pull(), labels: [] }], [{ ...pull(), url: issue().url }]])
        await assert.rejects(
          fetchReadyPullRequests('o', 'r', false, () => json(value)),
          /inventory|target/
        );
    })
  );
}

test('ready label creation distinguishes incomplete access from absence and reconciles one POST', async () => {
  for (const permissions of [{}, { push: false, admin: false, maintain: false }, { push: true }]) {
    let writes = 0;
    const run = async args => {
      if (args.includes('--jq')) return json(permissions);
      if (args.includes('POST')) {
        writes++;
        throw new Error('EOF');
      }
      assert.ok(args.includes('--slurp'));
      return json([[], writes ? ready : []]);
    };
    const result = await ensureReadyLabel('o', 'r', false, run);
    assert.equal(writes, permissions.push ? 1 : 0);
    assert.equal(result.success, Boolean(permissions.push));
    if (!permissions.push) assert.match(result.error, permissions.push === false ? /No permission/ : /invalid repository permissions/);
  }
  let count = 0;
  const denied = await ensureReadyLabel('o', 'r', false, () => {
    count++;
    return json({ message: 'Forbidden' });
  });
  assert.equal(count, 1);
  assert.equal(denied.success, false);
});

test('both label directions verify the destination before editing and after a lost response', async () => {
  for (const type of ['issue', 'pr']) {
    for (const outcome of ['lost', 'stale', 'wrong', 'moved']) {
      let writes = 0;
      const run = async args => {
        const [kind, action] = args;
        if (kind === 'api') return json([[event()]]);
        if (action === 'list') return json(kind === type ? [] : [kind === 'pr' ? pull() : issue()]);
        if (action === 'edit') {
          writes++;
          if (outcome === 'lost') throw new Error('EOF');
          return json({});
        }
        assert.equal(action, 'view');
        const row = kind === 'issue' ? issue() : pull();
        if (outcome === 'wrong' && kind === type) row.url = pullUrlFor('other', 'r', 4);
        if (outcome === 'moved' && kind === 'pr') row.body = 'Related to #2';
        if (kind === type && (!writes || outcome === 'stale')) row.labels = [];
        return json(row);
      };
      const result = await syncReadyTags('o', 'r', false, run);
      assert.equal(writes, ['wrong', 'moved'].includes(outcome) ? 0 : 1);
      assert.equal(result.synced, outcome === 'lost' ? 1 : 0);
      assert.equal(result.errors, outcome === 'lost' ? 0 : 1);
    }
  }
});

test('GitLab ready records go through the adapter and cannot rely on synthesized URLs or labels', async () => {
  const { dispatch } = await import('../src/lib/git-hosting/commands.mjs');
  const { getProvider } = await import('../src/lib/git-hosting/index.mjs');
  await withTarget({ provider: 'gitlab' }, async () => {
    const original = { iid: 4, web_url: pull().url, description: 'Fixes #2', labels: ['ready'], created_at: fields.createdAt, source_branch: 'topic', state: 'opened' };
    let row = original;
    const provider = getProvider('gitlab', { apiOnly: true, env: {}, maxAttempts: 1, fetch: async url => new globalThis.Response(JSON.stringify(url.includes('/labels') ? ready : [row])) });
    const run = async args => ({ stdout: await dispatch(provider, args, 'o/r') });
    assert.equal((await ensureReadyLabel('o', 'r', false, run)).success, true);
    assert.equal((await fetchReadyPullRequests('o', 'r', false, run))[0].url, pull().url);
    for (const field of ['web_url', 'labels', 'iid', 'description']) {
      row = { ...original, [field]: undefined };
      await assert.rejects(fetchReadyPullRequests('o', 'r', false, run), /native merge target|Incomplete PR/);
    }
  });
});

test('queue reports incomplete tag sync before considering an empty result', async () => {
  const { MergeQueueProcessor } = await import('../src/lib/telegram/merge/queue.mjs');
  const queue = new MergeQueueProcessor({ owner: 'o', repo: 'r', ensureReadyLabel: async () => ({ success: true }), syncReadyTags: async () => ({ errors: 1, errorDetails: [{ error: 'Missing timeline page' }] }), getAllReadyPRs: async () => [] });
  const status = await queue.initialize();
  assert.equal(status.success, false);
  assert.match(status.error, /Missing timeline page/);
});
