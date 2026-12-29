/** @hive-mind-test-suite default */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const start = JSON.parse(await readFile(new URL('../dev/log/issues/4452/pulls/4453/start-291.json', import.meta.url), 'utf8'));
import { createFakeGitHub } from '../experiments/issue-3354/fake-github.mjs';
import { checkIssueLinksBeforeMerge } from '../src/lib/github/issues/issue-link-verification.mjs';
import { fetchMergedPullRequestSnapshot } from '../src/lib/github/issues/post-merge-issue-closing.mjs';
import { repairRequiredIssueLinks } from '../src/lib/github/pulls/pr-issue-link-repair.mjs';

test('Start #291 refreshes missing intake and excludes PRs from repair, verification and sweep', async () => {
  const slug = 'link-foundation/start';
  const key = n => slug + '#' + n;
  const github = createFakeGitHub({ repos: { [slug]: { default_branch: 'main' } }, prs: { [key(291)]: { body: start.body, head: 'feature', linked: [284, 302].map(key) }, [key(287)]: {}, 'link-assistant/hive-mind#3929': {} }, issues: { [key(284)]: { state: 'closed' }, [key(302)]: { state: 'open' } } });
  const params = { owner: 'link-foundation', repo: 'start', prNumber: 291, run: github.run };
  const repair = await repairRequiredIssueLinks(params);
  assert.equal(repair.checked, true, repair.error);
  assert.equal(repair.updated, false);
  const stale = await repairRequiredIssueLinks({ ...params, issueNumber: 287, run: args => (args[1] === 'repos/' + slug + '/issues/287' ? { code: 0, stdout: JSON.stringify({ number: 287, pull_request: {} }) } : github.run(args)) });
  assert.equal(stale.checked, true, stale.error);
  assert.equal(stale.updated, false);
  assert.notEqual(stale.issueRef, '#287');
  const { blocker, snapshot } = await checkIssueLinksBeforeMerge(params);
  assert.equal(blocker, null);
  assert.deepEqual(
    snapshot.issues.map(i => i.number),
    [284, 302]
  );
  github.state.prs[key(291)].body += '\nThe upstream process fix link-assistant/hive-mind#3929 is still open.';
  github.state.prs[key(291)].merged = true;
  assert.deepEqual(
    (await fetchMergedPullRequestSnapshot(params)).issues.map(i => i.number),
    [284, 302]
  );
  const run = args => (args.some(arg => arg.includes('issueOrPullRequest')) ? { code: 0, stdout: '{"data":{}}' } : github.run(args));
  assert.equal((await checkIssueLinksBeforeMerge({ ...params, run })).blocker.reason, 'issue_link_verification_failed');
});

import { pullRequestIssueUrl, lookupPullRequestIssue } from '../src/lib/github/issues/pull-request-issue-url.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { primaryScope, isIssueTarget } from '../src/lib/github/issues/issue-link-verification.mjs';

test('typed closing issues override self references and ambiguous prose, including a later page', async () => {
  const ctx = { owner: 'o', repo: 'r', number: 41 };
  const url = 'https://github.com/o/r/issues/40';
  for (const body of ['Fixes #41', 'Fixes #41 and closes #40']) assert.equal(await pullRequestIssueUrl(ctx, { body, closingIssuesReferences: [{ url }] }), url);
  assert.equal(await pullRequestIssueUrl(ctx, { body: 'The upstream process fix other/repo#123 is still open.' }), undefined);
  const run = args => {
    assert.ok(args.includes('--paginate'));
    return { stdout: JSON.stringify([[], [40]].map((numbers, i) => ({ data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: i === 0, endCursor: i ? null : 'next' }, nodes: numbers.map(number => ({ number, repository: { nameWithOwner: 'o/r' } })) } } } } }))) };
  };
  assert.equal(await lookupPullRequestIssue(ctx, { body: 'Fixes #41' }, run), url);
});
for (const provider of ['gitlab', 'bitbucket'])
  test(provider + ' checks equal-number issues independently from reviews', () =>
    withTarget({ provider }, async () => {
      const url = provider === 'gitlab' ? 'https://gitlab.com/o/r/-/issues/41' : 'https://bitbucket.org/o/r/issues/41';
      const ctx = { owner: 'o', repo: 'r', number: 41, provider };
      const run = args => ({ stdout: JSON.stringify(args[1].endsWith('/sub_issues') ? [[]] : { html_url: url, number: 41, body: '' }) });
      assert.equal(await pullRequestIssueUrl(ctx, { body: 'Fixes #41' }, run), url);
      assert.equal((await primaryScope({ ...ctx, issueNumber: 41, prNumber: 41, run })).length, 1);
      await assert.rejects(
        isIssueTarget(ctx, () => ({ stdout: '{"number":41}' })),
        /identity/
      );
    })
  );
