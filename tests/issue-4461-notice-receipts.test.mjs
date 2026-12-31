/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { postKillRecoveryNotice } from '../src/lib/sessions/kill/recovery.mjs';
import { publishMemoryReports } from '../src/lib/sessions/memory-report.mjs';
import { announceKillOnPullRequest } from '../src/lib/sessions/monitor/kill-sections.mjs';
import { retryRecoveryNotices } from '../src/lib/sessions/recovery-notice.mjs';

const target = 'https://github.com/a/b/pull/9';
const url = target + '#issuecomment-37';
const options = { pullRequestUrl: target, body: 'warning', writeFile: async () => {}, unlink: async () => {} };
const receipt = globalThis.crypto.randomUUID();

test('a successful process must return the intended comment handle', async () => {
  for (const result of [{ stdout: '' }, { stdout: target + '#issuecomment-0' }, { stdout: target + '#issuecomment-38' }, { stdout: url, signal: 'SIGTERM' }, { stdout: url, killed: true }, { stdout: url, error: 'failed' }, { stdout: url, stderr: 'read interrupted' }, { stdout: url + '\n' + url }, { stdout: 'https://github.com/a/b/pull/8#issuecomment-37' }]) {
    const outcome = await postKillRecoveryNotice({ ...options, commentUrl: url, receipt, runCommand: async () => ({ code: 0, ...result }) });
    assert.equal(outcome.posted, false);
    assert.equal(outcome.url, null);
  }
});

test('ambiguous or interrupted lookups cannot authorize another warning', async () => {
  for (const result of [{ stdout: '0' }, { stdout: '37', signal: 'SIGTERM' }, { stdout: '', stderr: 'pagination interrupted' }, { stdout: '', success: false }, { stdout: '', killed: true }, { stdout: '37\n38' }, { stdout: [] }]) {
    let writes = 0;
    const posted = await postKillRecoveryNotice({
      ...options,
      reconcile: true,
      receipt,
      runCommand: async (_, args) => {
        if (args[1] === 'user') return { code: 0, stdout: '7' };
        if (args.includes('--paginate')) return { code: 0, ...result };
        writes++;
        return { code: 0, stdout: url };
      },
    });
    assert.equal(writes, 0);
    assert.equal(posted.posted, false);
  }
});

test('invalid targets or receipt tokens are rejected before creating files or sending requests', async () => {
  for (const override of [{ pullRequestUrl: 'https://badgithub.com/a/b/pull/9' }, { pullRequestUrl: 'https://github.com/../b/pull/9' }, { pullRequestUrl: 'https://github.com/a/b/pull/0' }, { receipt: 'user content' }]) {
    let effects = 0;
    const outcome = await postKillRecoveryNotice({
      ...options,
      ...override,
      writeFile: async () => effects++,
      runCommand: async () => {
        effects++;
        return { code: 0, stdout: url };
      },
    });
    assert.equal(effects, 0);
    assert.equal(outcome.posted, false);
  }
});

test('overlapping body files stay private and cannot overwrite each other', async () => {
  const files = [];
  const ready = Promise.withResolvers();
  const post = body =>
    postKillRecoveryNotice({
      pullRequestUrl: target,
      body,
      runCommand: async (_, args) => {
        const path = args.at(-1);
        files.push(path);
        if (files.length === 2) ready.resolve();
        await ready.promise;
        assert.equal((await stat(path)).mode & 0o077, 0);
        assert.equal(await readFile(path, 'utf8'), body);
        return { code: 0, stdout: url };
      },
    });
  const outcomes = await Promise.all([post('one'), post('two')]);
  assert.equal(new Set(files).size, 2);
  assert.ok(outcomes.every(result => result.posted));
  for (const path of files) await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('memory warnings require distinct native handles in order and serialize concurrent checks', async () => {
  const item = { number: 1, running: true, startedAt: '2026-12-30T01:00:00Z' };
  const session = { resolvedPullRequestUrl: target, memoryReports: [item] };
  const requests = [];
  const publish = async ({ body }) => {
    requests.push(body);
    return { posted: true, url };
  };
  assert.deepEqual(await Promise.all([publishMemoryReports(session, { publish }), publishMemoryReports(session, { publish })]), [false, false]);
  assert.equal(requests.filter(body => body.includes('Solution Draft Log')).length, 1);
  assert.equal(item.warningUrl, url);
  assert.equal(item.startUrl, undefined);
  assert.equal(item.pending, true);
  assert.equal(await publishMemoryReports(session, { publish: async () => ({ posted: true, url: target + '#issuecomment-38' }) }), true);
  assert.equal(item.startUrl, target + '#issuecomment-38');
  item.running = false;
  assert.equal(await publishMemoryReports(session, { publish: async () => ({ posted: true }) }), false);
  assert.equal(item.pending, true);
});

test('terminal kill notices survive an ambiguous create and resume with the same receipt', async () => {
  const info = {};
  let snapshot;
  let creates = 0;
  const persist = () => {
    snapshot = globalThis.structuredClone(info);
  };
  const result = await announceKillOnPullRequest({
    sessionInfo: info,
    sessionName: 'worker',
    pullRequestUrl: target,
    exitCode: 137,
    persist,
    runCommand: async () => {
      creates++;
      return { code: 0, stdout: '' };
    },
  });
  assert.equal(result.posted, false);
  assert.ok(snapshot.recoveryNotices[0].submitted);
  const resumed = globalThis.structuredClone(snapshot);
  let edits = 0;
  assert.equal(
    await retryRecoveryNotices(resumed, {
      persist: () => true,
      runCommand: async (_, args) => {
        if (args[1] === 'user') return { code: 0, stdout: '1' };
        if (args.includes('--paginate')) {
          assert.ok(args.at(-1).includes(snapshot.recoveryNotices[0].receipt));
          return { code: 0, stdout: '37' };
        }
        if (args.includes('PATCH')) edits++;
        else creates++;
        return { code: 0, stdout: url };
      },
    }),
    true
  );
  assert.equal(creates, 1);
  assert.equal(edits, 1);
  assert.equal(resumed.recoveryNotices.length, 0);
});

test('retaining a stopped container does not postpone a terminal notice until removal', async t => {
  const { trackSession, monitorSessions, resetSessionMonitorForTests } = await import('../src/lib/sessions/monitor/index.mjs');
  resetSessionMonitorForTests();
  t.after(resetSessionMonitorForTests);
  const info = { sessionId: 'worker', executionUuid: 'exec', isolationBackend: 'docker', tool: 'claude', retainedForResume: true, completionNotifiedAt: 123, completionExitCode: 137, recoveryNotices: [{ target, attempt: 1, kind: 'terminal', receipt, body: 'warning', submitted: true }] };
  trackSession('worker', info);
  let edits = 0;
  const opts = {
    onlySession: 'worker',
    isolationRunner: { inspectDockerContainerState: async () => 'exited' },
    runCommand: async (_, args) => {
      if (args[1] === 'user') return { code: 0, stdout: '1' };
      if (args.includes('--paginate')) return { code: 0, stdout: '37' };
      assert.ok(args.includes('PATCH'));
      edits++;
      return { code: 0, stdout: url };
    },
  };
  await monitorSessions({}, false, opts);
  await monitorSessions({}, false, opts);
  assert.equal(edits, 1);
  assert.equal(info.recoveryNotices.length, 0);
  assert.equal(info.retainedForResume, true);
});

test('concurrent terminal updates and a restored retry edit one durable handle', async () => {
  let info = {};
  let creates = 0;
  const bodies = [];
  const opts = {
    pullRequestUrl: target,
    sessionName: 'worker',
    exitCode: 137,
    persist: () => true,
    runCommand: async (_, args) => {
      if (args.includes('--paginate')) return { code: 0, stdout: '' };
      if (args[1] === 'user') return { code: 0, stdout: '7' };
      if (args.includes('PATCH')) bodies.push(JSON.parse(await readFile(args[args.indexOf('--input') + 1], 'utf8')).body);
      else {
        creates++;
        bodies.push(await readFile(args.at(-1), 'utf8'));
      }
      return { code: 0, stdout: url };
    },
  };
  const send = () => announceKillOnPullRequest({ ...opts, sessionInfo: info });
  const results = await Promise.all([send(), send()]);
  assert.ok(results.every(result => result.posted));
  assert.equal(creates, 1);
  const { serializeSessionInfo } = await import('../src/lib/sessions/store.mjs');
  info = serializeSessionInfo(info);
  assert.equal((await send()).posted, true);
  assert.equal(creates, 1);
  assert.equal(bodies.length, 1);
  opts.exitCode = 143;
  assert.equal((await send()).posted, true);
  assert.equal(creates, 1);
  assert.match(bodies[1], /143/);
  info.launchAttempt = 2;
  assert.equal((await send()).posted, true);
  assert.equal(creates, 2);
});
