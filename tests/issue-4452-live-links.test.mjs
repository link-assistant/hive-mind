/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportLivePullRequestLink } from '../src/lib/sessions/live-pr-link.mjs';
import { taskLink, matchesTaskLink } from '../src/lib/sessions/task-target.mjs';

for (const [repo, id] of [
  ['gh-manager', 40],
  ['gh-manager', 55],
  ['package-registry-manager', 177],
  ['package-registry-manager', 221],
  ['mem-rs', 66],
  ['cpp', 77],
  ['swift', 16],
  ['rust', 343],
  ['kotlin', 21],
  ['php', 86],
  ['js', 392],
]) {
  test('repository execution retains issue and PR through monitor restart ' + repo + ' ' + id, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'live-links-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const url = 'https://github.com/' + (repo.endsWith('manager') ? 'link-foundation' : 'linksplatform') + '/' + repo;
    const issue = url + '/issues/' + id;
    const pr = url + '/pull/' + (id + 1);
    const logPath = join(dir, 'worker.log');
    const edits = [];
    const options = { sessionName: 'example', bot: { telegram: {} }, sessionInfo: { command: 'solve', urlContext: taskLink(url), messageId: 2, chatId: 1, logPath, infoBlock: 'Repository: ' + url }, editMessage: async (...args) => edits.push(args[4]) };
    await writeFile(logPath, 'PR URL: https://github.com/other/repo/pull/5\nquoted PR URL: ' + url + '/pull/1\n✅ Created combined issue: ' + issue + '\n');
    await reportLivePullRequestLink(options);
    assert.ok(edits[0].includes(issue));
    options.sessionInfo = globalThis.structuredClone(options.sessionInfo);
    await appendFile(logPath, '📍 PR URL: ' + pr + '\n');
    await reportLivePullRequestLink(options);
    await reportLivePullRequestLink({ ...options, completed: true });
    assert.equal(edits.length, 2);
    for (const link of [issue, pr]) {
      assert.ok(edits[1].includes(link));
      assert.ok(matchesTaskLink(link, options.sessionInfo));
    }
  });
}

test('queue retains the submitted target plus distinct issue and pull request links', async () => {
  const { formatQueueItemLink, linkedIssue } = await import('../src/lib/telegram/solve/queue.helpers.mjs');
  const url = 'https://github.com/link-foundation/gh-manager';
  const { resolvedIssueUrl, resolvedPullRequestUrl } = linkedIssue({ resolvedIssueUrl: url + '/issues/55', resolvedPullRequestUrl: url + '/pull/56' });
  const result = formatQueueItemLink(url, resolvedIssueUrl, resolvedPullRequestUrl);
  for (const target of [url, url + '/issues/55', url + '/pull/56']) assert.ok(result.includes('](' + target + ')'));
  assert.equal(formatQueueItemLink(resolvedPullRequestUrl, resolvedIssueUrl, resolvedPullRequestUrl).split('/pull/56').length, 2);
});
