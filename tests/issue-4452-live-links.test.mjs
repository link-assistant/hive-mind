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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSessionStore } from '../src/lib/sessions/store.mjs';

test('manager keeps the verified pair and memory evidence when a session, container and log have gone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manager-links-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSessionStore({ dir });
  const executionUuid = 'aaaaaaaa-0000-1111-2222-333333333333';
  const repo = 'https://github.com/link-foundation/gh-manager';
  const resolvedIssueUrl = repo + '/issues/40';
  const resolvedPullRequestUrl = repo + '/pull/41';
  const memoryReports = [{ number: 1, main: false, kills: 2, running: false, peak: 101, limit: 100, exitCode: 0, warningBody: 'PRIVATE', warningUrl: resolvedPullRequestUrl + '#issuecomment-3' }];
  store.persist('worker', { executionUuid, resolvedIssueUrl, resolvedPullRequestUrl, memoryReports, url: repo, chatId: 123456789, messageThreadId: 78901, queueItemId: 'private-queue', isolationBackend: 'docker' });
  store.remove('worker', { status: 'executed', exitCode: 0 });
  await store.flush();
  assert.deepEqual(await store.load(), []);
  await writeFile(join(dir, 'telegram-bot-20261226.log'), ['2026-12-26T00:00:00Z INFO EVENT queue_added {"queueId":"private-queue"}', '2026-12-26T00:01:00Z INFO EVENT intake_received {"chatId":123456789,"threadId":78901}', '2026-12-26T00:02:00Z INFO EVENT intake_received {"chatId":123456789,"threadId":78902}'].join('\n'));
  const row = { uuid: executionUuid, status: 'executed', url: repo, exitCode: 0, exitReason: 'memory-exhaustion (v8-heap-limit)', memoryExhausted: true, startTime: '2026-12-26T00:04:00Z', endTime: '2026-12-26T00:05:00Z' };
  const other = { ...row, uuid: executionUuid.replace('aaaa', 'bbbb') };
  await writeFile(join(dir, '$'), "#!/bin/sh\necho '" + JSON.stringify({ executions: [row, other] }) + "'\n", { mode: 0o700 });
  const run = async (script, ...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['src/hive-manager/task/' + script + '.mjs', ...args], { env: { ...process.env, PATH: dir + ':' + process.env.PATH, HIVE_MIND_LOG_DIR: dir, HIVE_MIND_STATE_DIR: dir } });
    assert.doesNotMatch(stdout, /PRIVATE|123456789|78901|private-queue/);
    return JSON.parse(stdout);
  };
  // The eventual receipt arrived after the original worker had been removed.
  store.deliveries.persist('worker', { executionUuid, resolvedPullRequestUrl, memoryReports: [{ ...memoryReports[0], startUrl: resolvedPullRequestUrl + '#issuecomment-4' }] });
  store.deliveries.remove('worker');
  store.persist('worker', { executionUuid: other.uuid, url: repo });
  await store.flush();
  const list = await run('list', '--output-format', 'json');
  assert.equal(list.executions[0].exitReason, null);
  assert.equal(list.executions[0].launcherMemoryHint, 'successful-exit');
  assert.equal(list.executions[0].issueUrl, resolvedIssueUrl);
  assert.equal(list.executions[1].prUrl, undefined);
  assert.equal(list.executions[0].memoryReports[0].startUrl, resolvedPullRequestUrl + '#issuecomment-4');
  const [report] = await run('report', '--collect', resolvedPullRequestUrl);
  assert.deepEqual(
    report.controller.sources[0].events.map(e => [e.event, e.scope]),
    [
      ['queue_added', 'owned'],
      ['intake_received', 'mention'],
    ]
  );
  assert.equal(report.issueUrl, resolvedIssueUrl);
  assert.equal(report.prUrl, resolvedPullRequestUrl);
  assert.equal(report.evidence.available, false);
  assert.equal(report.evidence.memoryReports[0].warningUrl, memoryReports[0].warningUrl);
  assert.equal(report.evidence.memoryReports[0].kills, 2);
});

import { scanLogForLivePullRequestUrl } from '../src/lib/sessions/live-pr-link.mjs';
import { rename } from 'node:fs/promises';
test('terminal scan drains split producer records and flushes an unterminated final line after rotation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'split-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.log');
  const url = 'https://github.com/o/r';
  const ctx = taskLink(url);
  const issueUrl = url + '/issues/40',
    prUrl = url + '/pull/41';
  await writeFile(file, 'Issue URL: ' + issueUrl + '\nPR URL: ' + prUrl);
  const options = { sessionInfo: { url, logPath: file }, completed: true };
  await reportLivePullRequestLink(options);
  assert.equal(options.sessionInfo.resolvedIssueUrl, issueUrl);
  assert.equal(options.sessionInfo.resolvedPullRequestUrl, prUrl);
  const cursor = options.sessionInfo.livePullRequest;
  await rename(file, file + '.1');
  await writeFile(file, '[HIVE-MIND SOLVE] ' + JSON.stringify({ padding: 'x'.repeat(3500), issueUrl, prUrl }));
  const partial = await scanLogForLivePullRequestUrl(file, ctx, { ...cursor, chunkBytes: 1500 });
  assert.equal(partial.url, null);
  const final = await scanLogForLivePullRequestUrl(file, ctx, { ...partial, completed: true, chunkBytes: 100 });
  assert.equal(final.url, prUrl);
  assert.equal(final.issueUrl, issueUrl);
});
test('429 throttles edits while discovery continues through handover and recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'delayed-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'task.log'),
    url = 'https://github.com/a/b';
  const edits = [];
  const options = {
    now: 1000,
    bot: { telegram: {} },
    sessionName: 'example',
    sessionInfo: { url, logPath, messageId: 1, chatId: 1 },
    editMessage: async (...args) => {
      edits.push(args[4]);
      if (edits.length === 1) throw Object.assign(new Error('wait'), { response: { error_code: 429, parameters: { retry_after: 45 } } });
    },
  };
  await writeFile(logPath, 'Issue URL: ' + url + '/issues/40\n');
  await reportLivePullRequestLink(options);
  options.sessionInfo = globalThis.structuredClone(options.sessionInfo);
  options.sessionInfo.recoveryLifecycle = { phase: 'running', attempt: 1 };
  await appendFile(logPath, 'PR URL: ' + url + '/pull/41\n');
  await reportLivePullRequestLink({ ...options, now: 2100 });
  assert.equal(options.sessionInfo.resolvedPullRequestUrl, url + '/pull/41');
  assert.equal(edits.length, 1);
  await reportLivePullRequestLink({ ...options, now: 47000 });
  assert.equal(edits.length, 2);
  for (const value of ['Recovery', '/issues/40', '/pull/41']) assert.ok(edits[1].includes(value), edits[1]);
});
