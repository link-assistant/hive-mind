/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureAttemptLog, uploadAttemptLog } from '../src/recovery/attempt-log.mjs';
import { attachIntermediateSessionLog, parsePullRequestUrl } from '../src/lib/sessions/kill/recovery.mjs';
import { publishMemoryReports } from '../src/lib/sessions/memory-report.mjs';
import { remainingDelivery, reconcileDeliveries } from '../src/lib/sessions/monitor/delivery.mjs';
import { finishMemoryTrace, startMemoryTrace } from '../src/lib/sessions/monitor/memory-trace.mjs';

const pullRequestUrl = 'https://github.com/a/b/pull/8';
async function fixture(t, text = 'first') {
  const dir = await mkdtemp(join(tmpdir(), 'attempt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'worker.log');
  await writeFile(logPath, text);
  return logPath;
}

test('absent or corrupt boundaries never select the live log', async t => {
  const path = await fixture(t);
  const range = await captureAttemptLog(path);
  await appendFile(path, 'second');
  for (const value of [null, undefined, { ...range, start: undefined }, { ...range, end: NaN }, { ...range, start: -1 }, { ...range, end: 0 }]) {
    assert.equal(await uploadAttemptLog(value, { logFile: path }, () => assert.fail('uploaded unscoped log')), false);
  }
  for (const start of [Infinity, NaN, null, -1, 1.5, 1000]) assert.equal(await captureAttemptLog(path, start), null);
  assert.equal(await captureAttemptLog(join(path, '..')), null);
  assert.equal(await uploadAttemptLog(range, {}, ({ logFile }) => readFile(logFile, 'utf8')), 'first');
});

test('a symlink to the same inode and a replacement file are both refused', async t => {
  const path = await fixture(t);
  const range = await captureAttemptLog(path);
  await rename(path, path + '.1');
  await symlink(path + '.1', path);
  assert.equal(await captureAttemptLog(path), null);
  await assert.rejects(uploadAttemptLog(range, {}, () => true));
  await rm(path);
  await writeFile(path, 'other');
  await assert.rejects(uploadAttemptLog(range, {}, () => true));
});

test('truncated, split or quoted receipt text cannot stand in for an upload', async t => {
  const prefix = '✅ Solution draft log uploaded to Pull Request as ';
  const marker = prefix + 'comment (id=123)';
  const text = 'x'.repeat(65535 - Buffer.byteLength(marker)) + '\n' + marker + ' example\n' + prefix + 'private \n' + prefix + 'commentary\n' + prefix + 'comment (id=0)\n' + marker;
  const path = await fixture(t, text);
  const send = async () => uploadAttemptLog(await captureAttemptLog(path), {}, ({ logFile }) => readFile(logFile, 'utf8'));
  assert.equal(await send(), text);
  await appendFile(path, '\n');
  assert.equal(await send(), true);
});

test('an upload targets a complete, supported pull request URL', () => {
  for (const url of ['https://badgithub.com/a/b/pull/8', 'https://unrelated.test/?q=' + pullRequestUrl, pullRequestUrl + 'abc', pullRequestUrl + '000000000000000000', 'https://github.com/../b/pull/8']) assert.equal(parsePullRequestUrl(url), null);
  assert.equal(parsePullRequestUrl(pullRequestUrl + '#issuecomment-123').number, 8);
  assert.equal(parsePullRequestUrl('https://gitlab.com/group/sub/b/-/merge_requests/8').number, 8);
  assert.equal(parsePullRequestUrl('https://bitbucket.org/a/b/pull-requests/8').number, 8);
});

test('only affirmative receipts or complete trace links count as uploaded', async () => {
  const attach = attachLog => attachIntermediateSessionLog({ attachLogs: true, pullRequestUrl, attachLog, logPath: 'worker', attachOptions: { memoryAttachment: true } });
  const privateUrl = new URL('https://example.org/a');
  privateUrl.username = 'user';
  privateUrl.password = 'pass';
  const links = '- [View sanitized partial trace](https://example.org/a)';
  for (const result of [null, undefined, false, 0, {}, { links: ' ' }, { links: 'invalid' }, { links: links + '\nmalformed' }, { links, success: false }, { links, error: 'denied' }, { links: `[trace](${privateUrl})` }]) assert.equal((await attach(() => result)).uploaded, false);
  assert.equal((await attach(() => true)).uploaded, true);
  assert.equal((await attach(() => ({ links }))).links, links);
  const failed = await attach(() => {
    throw new Error('PRIVATE');
  });
  assert.equal(failed.uploaded, false);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
});

test('simultaneous memory captures upload once and never capture a successor for a restored warning', async t => {
  const logPath = await fixture(t);
  const item = { attachment: 'pending', target: pullRequestUrl, warningUrl: pullRequestUrl + '#issuecomment-1' };
  const session = { resolvedPullRequestUrl: pullRequestUrl, memoryReports: [item] };
  let sent = 0;
  const options = {
    logPath,
    persist: () => true,
    attachLog: async () => {
      sent++;
      return { links: '[partial](https://example.org/a)' };
    },
    publish: async ({ commentUrl }) => ({ posted: true, url: commentUrl }),
  };
  await Promise.all([startMemoryTrace(session, item, options), startMemoryTrace(session, item, options)]);
  await finishMemoryTrace(session, options);
  assert.equal(sent, 1);
  assert.equal(item.attachment, 'published');
  const restored = { ...item, attachment: 'pending', startedAt: '2026-12-29T01:00:00Z' };
  session.memoryReports = [restored];
  await finishMemoryTrace(session, options);
  assert.equal(sent, 1);
  assert.equal(restored.attachment, 'unavailable');
});

test('the uploader waits for durable capture and preserves a failed receipt write', async t => {
  const logPath = await fixture(t);
  const item = { attachment: 'pending', target: pullRequestUrl, warningUrl: pullRequestUrl + '#issuecomment-1' };
  const session = { resolvedPullRequestUrl: pullRequestUrl, memoryReports: [item] };
  let sent = 0;
  const options = {
    logPath,
    persist: () => false,
    attachLog: async () => {
      sent++;
      return true;
    },
  };
  await startMemoryTrace(session, item, options);
  assert.equal(sent, 0);
  assert.equal(item.attachment, 'pending');
  assert.equal(item.pending, true);
  options.persist = async () => {
    if (item.attachment === 'published') throw new Error('PRIVATE');
    return true;
  };
  await startMemoryTrace(session, item, options);

  await finishMemoryTrace(session, { ...options, persist: () => true, publish: async ({ commentUrl }) => ({ posted: true, url: commentUrl }) });
  assert.equal(item.attachment, 'published');
  assert.equal(sent, 1);
});

test('an unknown resume offset cannot include previous work in an attachment', async t => {
  const logPath = await fixture(t);
  for (const session of [{ explicitResumeLogStartBytes: null }, { killRecoveryResumed: true }, { killRecoveryLogStartBytes: -1 }]) {
    const item = { attachment: 'pending', target: pullRequestUrl, warningUrl: pullRequestUrl + '#issuecomment-1' };
    await startMemoryTrace(session, item, { logPath, attachLog: () => assert.fail('unexpected upload') });
    assert.equal(item.range, undefined);
  }
});

test('terminal delivery retains a frozen trace after the warning was already acknowledged', async t => {
  const logPath = await fixture(t, 'attempt one\n');
  const item = { number: 1, attachment: 'pending', range: await captureAttemptLog(logPath) };
  const info = { resolvedPullRequestUrl: pullRequestUrl, memoryReports: [item] };
  const publish = async () => ({ posted: true, url: pullRequestUrl + '#issuecomment-2' });
  assert.ok(await publishMemoryReports(info, { publish }));
  await appendFile(logPath, 'successor\n');
  let saved = remainingDelivery(info);
  assert.ok(saved);
  let uploads = 0;
  const store = {
    load: async () => (saved ? [{ sessionName: 'old', sessionInfo: saved }] : []),
    persist: async (_, record) => {
      saved = record;
      return true;
    },
    remove: () => {
      saved = undefined;
    },
  };
  const options = {
    publish,
    attachLog: async ({ logFile }) => {
      uploads++;
      assert.equal(await readFile(logFile, 'utf8'), 'attempt one\n');
      return { links: '[partial](https://example.org/a)' };
    },
  };
  await reconcileDeliveries(store, { options, onError: assert.fail });
  assert.equal(saved, undefined);
  assert.equal(item.attachment, 'published');
  assert.equal(uploads, 1);
});

test('deferred delivery leaves the range pending if the upload intent cannot be saved', async t => {
  const range = await captureAttemptLog(await fixture(t));
  const item = { number: 1, attachment: 'pending', range };
  const info = { resolvedPullRequestUrl: pullRequestUrl, memoryReports: [item] };
  const publish = async () => ({ posted: true, url: pullRequestUrl + '#issuecomment-2' });
  await publishMemoryReports(info, { publish });
  let removed = false;
  const store = {
    load: async () => [{ sessionName: 'old', sessionInfo: info }],
    persist: async () => false,
    remove: () => {
      removed = true;
    },
  };
  await reconcileDeliveries(store, { options: { publish, attachLog: () => assert.fail('untracked upload') }, onError: assert.fail });
  assert.equal(removed, false);
  assert.ok(info.memoryReports);
});
