/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { currentHost } from '../src/lib/git-hosting/context.mjs';
import { resolvePullRequestState } from '../src/lib/github/pulls/pr-state.mjs';
import { findSessionPullRequestUrlInText, lookupSessionPullRequestUrl } from '../src/lib/github/pulls/session-own-pr.mjs';
import { ensureIssueLinkBeforeMerge } from '../src/lib/github/pulls/pr-issue-link-merge-gate.mjs';
import { listSolutionDrafts } from '../src/lib/github/pulls/list-solution-drafts.mjs';

const ctx = { owner: 'o', repo: 'r', number: 3 };
const url = 'https://github.com/o/r/pull/4';
const pr = { url, number: 4, headRefName: 'issue-3-abcdef123456', headRefOid: 'a'.repeat(40), state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' };

test('a matching branch cannot authorize a foreign or inconsistent recovery target', async () => {
  for (const candidate of [
    { ...pr, url: url.replace('/o/', '/other/') },
    { ...pr, number: 5 },
    { ...pr, url: 'https://gitlab.com/o/r/-/merge_requests/4' },
  ]) {
    const batchCheckPullRequestsForIssues = async () => ({ 3: { linkedPRs: [candidate] } });
    assert.equal(await lookupSessionPullRequestUrl(ctx, { batchCheckPullRequestsForIssues }), null);
  }
  for (const bad of ['https://example.org/?url=' + url, url + '000000000000000000', url + '-suffix', url + '/../../5']) assert.equal(findSessionPullRequestUrlInText(bad, ctx), null);
  assert.equal(findSessionPullRequestUrlInText('PR URL: ' + url + '#conversation', ctx), url);
});
test('session reads follow the provider of the session', async () => {
  const native = 'https://gitlab.com/o/r/-/merge_requests/4';
  const batchCheckPullRequestsForIssues = async () => {
    assert.equal(currentHost().name, 'gitlab');
    return { 3: { linkedPRs: [{ ...pr, url: native }] } };
  };
  assert.equal(await lookupSessionPullRequestUrl({ ...ctx, provider: 'gitlab' }, { batchCheckPullRequestsForIssues }), native);
});
test('a missing issue is optional, an invalid target or lost receipt must block merging', async () => {
  const input = { ...ctx, issueNumber: 3, prNumber: 4, ensureLink: async () => ({ checked: true }) };
  for (const changes of [{ issueNumber: 0 }, { prNumber: '04' }, { owner: '..' }, { repo: 'r/x' }]) assert.equal((await ensureIssueLinkBeforeMerge({ ...input, ...changes }))?.reason, 'issue_link_unverified');
  const blocker = await ensureIssueLinkBeforeMerge({
    ...input,
    ensureLink: async () => {
      throw Error('denied Authorization: Bearer sample-supersecret');
    },
  });
  assert.doesNotMatch(JSON.stringify(blocker), /sample-supersecret/);
});
test('draft summaries distinguish unavailable evidence across hosts from a proven empty result', async () => {
  const seen = [],
    lines = [];
  await listSolutionDrafts(
    { completed: ['https://github.com/o/r/issues/3', 'https://gitlab.com/o/r/-/issues/3', 'https://bitbucket.org/o/r/issues/3'] },
    async line => lines.push(line),
    async () => {
      const host = currentHost().name;
      seen.push(host);
      if (host === 'github') return { 3: { linkedPRs: [], error: 'denied' } };
      if (host === 'gitlab') throw Error('denied');
      return { 3: { linkedPRs: [], openPRCount: 0 } };
    }
  );
  assert.deepEqual(seen, ['github', 'gitlab', 'bitbucket']);
  assert.equal(lines.filter(line => line.includes('unavailable')).length, 2);
  assert.equal(lines.filter(line => line.includes('no PR found')).length, 1);
});

test('only consistent identity and merge evidence suppress recovery', async () => {
  for (const [provider, link] of [
    ['github', url],
    ['gitlab', 'https://gitlab.com/o/r/-/merge_requests/4'],
    ['bitbucket', 'https://bitbucket.org/o/r/pull-requests/4'],
  ]) {
    const resolve = changes =>
      resolvePullRequestState(link, {
        run: async args => {
          assert.equal(currentHost().name, provider);
          assert.deepEqual(args.slice(0, 5), ['pr', 'view', '4', '--repo', 'o/r']);
          return { stdout: JSON.stringify({ ...pr, url: link, ...changes }) };
        },
      });
    assert.equal((await resolve({})).merged, true);
    assert.equal((await resolve({ state: 'OPEN', mergedAt: null })).merged, false);
    for (const bad of [{ state: 'OPEN' }, { mergedAt: null }, { headRefOid: '0' }, { merged: false }, { number: 5 }, { url: link.replace('/o/', '/other/') }, { error: 'denied' }]) assert.equal(await resolve(bad), null);
  }
});

test('native recovery requires an observed URL, local id and consistent state before normalization', async () => {
  const { entity } = await import('../src/lib/git-hosting/records.mjs');
  const native = { iid: 4, web_url: 'https://gitlab.com/o/r/-/merge_requests/4', state: 'opened', merged_at: null };
  const target = { ...ctx, number: 4, provider: 'gitlab', type: 'pull', requirePullState: true };
  assert.equal(entity(native, target).state, 'OPEN');
  for (const bad of [{ web_url: null }, { iid: 5 }, { state: undefined }, { merged_at: pr.mergedAt }]) assert.throws(() => entity({ ...native, ...bad }, target));
});
