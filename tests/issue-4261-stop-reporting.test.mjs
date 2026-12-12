/**
 * Issue #4261, sections 9 and 12: what `/stop` of a Docker task reports.
 *
 *   - `/stop` is `docker stop` (SIGTERM, then SIGKILL after the grace period), not CTRL+C;
 *   - a SIGKILL that cuts off solve's interrupt-time auto-commit (e.g. inside a
 *     `lefthook` pre-commit hook) must be reported: the edits are only in the container;
 *   - the sticky `State.OOMKilled` / cgroup counters of an EARLIER child OOM are
 *     labelled with their time, and the PR notice no longer shows that time as "Detected at";
 *   - the recovery decision event no longer says `attemptRecovery: true` for a `/stop`;
 *   - Telegram is told before the (slow) PR log upload, which runs in a child process;
 *   - the log comment is titled for a `/stop`, and says monitoring continues after a recovery;
 *   - a stopped container is finalized as soon as it exits, not on the next 30 s poll.
 *
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describeInterruptedAutoCommit, describeStopSignals, findInterruptedAutoCommit } from '../src/session-stop-diagnostics.lib.mjs';
import { describeKillCause } from '../src/session-kill-diagnostics.lib.mjs';
import { buildKillRecoveryNotice } from '../src/session-kill-recovery.lib.mjs';
import { announceKillOnPullRequest, defaultAttachLog, ATTACH_LOG_CHILD_ENV } from '../src/session-monitor.kill-sections.lib.mjs';
import { attachLogInChildProcess, ATTACH_LOG_RESULT_PREFIX, serializableAttachOptions } from '../src/attach-log-process.lib.mjs';
import { followUpStoppedDockerTask } from '../src/session-pause.lib.mjs';
import { monitorSessions, monitorSessionNow, resetSessionMonitorForTests, setSessionLogger, trackSession, STALE_EXECUTING_MIN_AGE_MS } from '../src/session-monitor.lib.mjs';
import { initI18n, preloadAllLocales } from '../src/i18n.lib.mjs';

const PR_URL = 'https://github.com/owner/repo/pull/1138';
const OOM_AT = '2026-12-09T15:24:39.982Z';
const STOP_AT = '2026-12-09T18:00:14.000Z';

// Shape of the real a2917610 log tail (lines 182316–182779): the handler ran,
// listed 27 files, and was SIGKILLed inside lefthook's pre-commit.
const CUT_OFF_LOG = ['progress …', '[interrupt] +0ms handler entered', '', '⚠️  Session interrupted by user (CTRL+C)', '[interrupt] +36ms auto-commit: start', '', '🔍 Checking for uncommitted changes...', ' M apps/api/src/services/recruiter-runtime.ts', ' M packages/ai/src/gateway.ts', '?? packages/ai/src/new-file.ts', '📝 Found uncommitted changes', '💾 Auto-committing changes…', 'lefthook v2.3.2 · pre-commit', '┃  lint ❯'].join('\n');

test('findInterruptedAutoCommit spots an auto-commit SIGKILLed inside a pre-commit hook', () => {
  assert.deepEqual(findInterruptedAutoCommit(CUT_OFF_LOG), { stage: 'commit', hook: 'lefthook v2.3.2 · pre-commit', files: 3 });
  assert.match(describeInterruptedAutoCommit(findInterruptedAutoCommit(CUT_OFF_LOG)), /3 changed file\(s\) were NOT committed or pushed and exist only inside the stopped container/);
});

test('findInterruptedAutoCommit stays quiet when the auto-commit finished or never started', () => {
  assert.equal(findInterruptedAutoCommit(`${CUT_OFF_LOG}\n✅ Changes committed successfully\n✅ Changes pushed successfully`), null);
  assert.equal(findInterruptedAutoCommit(`${CUT_OFF_LOG}\n[interrupt] +12000ms auto-commit: done`), null);
  assert.equal(findInterruptedAutoCommit('⚠️  Session interrupted by user (CTRL+C)\n🔍 Checking for uncommitted changes...\n✅ No uncommitted changes found'), null);
  assert.equal(findInterruptedAutoCommit('ordinary log without an interrupt'), null);
  // Committed but SIGKILLed before the push landed.
  assert.equal(findInterruptedAutoCommit(`${CUT_OFF_LOG}\n✅ Changes committed successfully`).stage, 'push');
});

test('findInterruptedAutoCommit names husky/plain hooks and scans a hostile line in linear time', () => {
  const started = `⚠️  ${'Session interrupted by user (CTRL+C)'}\n💾 Auto-committing changes (2 files)...\n`;
  assert.equal(findInterruptedAutoCommit(`${started}husky - pre-commit hook running\n`).hook, 'husky - pre-commit');
  assert.equal(findInterruptedAutoCommit(`${started}running pre-commit hook: eslint\n`).hook, 'pre-commit hook: eslint');
  const hostile = `${started}${'lefthook '.repeat(50000)}\n`;
  const t0 = Date.now();
  assert.equal(findInterruptedAutoCommit(hostile).hook, null);
  assert.ok(Date.now() - t0 < 1000, 'hook lookup must not backtrack polynomially');
});

test('describeStopSignals says SIGTERM → SIGKILL for docker, never CTRL+C', () => {
  assert.match(describeStopSignals({ isolationBackend: 'docker', exitCode: 137 }), /SIGTERM, then SIGKILL/);
  assert.doesNotMatch(describeStopSignals({ isolationBackend: 'docker', exitCode: 137 }), /CTRL\+C/);
  assert.doesNotMatch(describeStopSignals({ isolationBackend: 'screen', exitCode: 137 }), /CTRL\+C/);
});

test('describeKillCause: a /stop over an earlier OOM is attributed to the stop, with the OOM labelled as earlier', () => {
  const diagnosis = describeKillCause({ logText: CUT_OFF_LOG, oomKilled: true, exitCode: 137, stopRequestedByUser: true, isolationBackend: 'docker', oomEventObservedAt: OOM_AT, reportedCgroupMemory: { limitBytes: 2 ** 33, peakBytes: 2 ** 33, oomEvents: 8, oomKills: 5 } });
  assert.equal(diagnosis.stoppedByOperator, true);
  assert.match(diagnosis.summary, /^stopped by operator \(\/stop\) — `docker stop`/);
  assert.match(diagnosis.summary, /auto-commit was cut off/);
  const evidence = diagnosis.evidence.join('\n');
  assert.doesNotMatch(evidence, /requested with CTRL\+C/, 'the old, inaccurate CTRL+C wording is gone');
  assert.match(evidence, /State\.OOMKilled = true.*earlier OOM event first observed at 2026-12-09T15:24:39\.982Z/);
  assert.match(evidence, /cgroup reading.*cumulative counters.*2026-12-09T15:24:39\.982Z/);
  assert.match(evidence, /NOT committed or pushed/);
});

test('describeKillCause: no cut-off warning for a kill that was not a stop', () => {
  const diagnosis = describeKillCause({ logText: 'no interrupt here', exitCode: 137, isolationBackend: 'docker' });
  assert.equal(diagnosis.autoCommitCutOff, null);
  assert.equal(diagnosis.stoppedByOperator, false);
});

test('buildKillRecoveryNotice: a /stop shows when it was requested, not the old OOM time as "Detected at"', () => {
  const diagnosis = describeKillCause({ logText: CUT_OFF_LOG, oomKilled: true, exitCode: 137, stopRequestedByUser: true, isolationBackend: 'docker', oomEventObservedAt: OOM_AT });
  const body = buildKillRecoveryNotice({ diagnosis, exitCode: 137, sessionName: 's', observedAt: OOM_AT, stoppedAt: STOP_AT, attachLogs: true, logAttached: true });
  assert.match(body, /## 🛑 Working session stopped by operator \(\/stop\)/);
  assert.match(body, /\*\*Stop requested at:\*\* 2026-12-09T18:00:14\.000Z/);
  assert.match(body, /\*\*Earlier container OOM event observed at:\*\* 2026-12-09T15:24:39\.982Z \(before the stop; not its cause\)/);
  assert.doesNotMatch(body, /Detected at/);
  assert.doesNotMatch(body, /CTRL\+C, sent by/);
  assert.match(body, /\[!WARNING\]\n> \*\*Uncommitted work left behind:\*\*/);
  assert.match(body, /📎 The working-session log was uploaded/);
  // A genuine kill still says "Detected at".
  const kill = buildKillRecoveryNotice({ diagnosis: describeKillCause({ exitCode: 137, oomKilled: true }), exitCode: 137, observedAt: OOM_AT });
  assert.match(kill, /\*\*Detected at:\*\* 2026-12-09T15:24:39\.982Z/);
});

test('announceKillOnPullRequest titles a /stop log honestly and keeps monitoring open after a recovery', async () => {
  const uploads = [];
  const attachLog = async options => uploads.push(options);
  const runCommand = async () => ({ code: 0, stdout: `${PR_URL}#issuecomment-1`, stderr: '' });
  const sessionInfo = { args: [PR_URL, '--attach-logs'], logPath: '/tmp/x.log', stopRequestedAt: STOP_AT };
  const diagnosis = describeKillCause({ logText: CUT_OFF_LOG, exitCode: 137, stopRequestedByUser: true, isolationBackend: 'docker' });
  await announceKillOnPullRequest({ pullRequestUrl: PR_URL, sessionName: 's', sessionInfo, diagnosis, exitCode: 137, attachLog, runCommand });
  assert.equal(uploads[0].customTitle, '📎 Working-session log (stopped by operator with /stop)');
  assert.notEqual(uploads[0].monitoringContinues, true);

  await announceKillOnPullRequest({ pullRequestUrl: PR_URL, sessionName: 's', sessionInfo: { args: [PR_URL, '--attach-logs'], logPath: '/tmp/x.log' }, diagnosis: describeKillCause({ exitCode: 137, oomKilled: true }), exitCode: 137, resumed: true, recoverySessionId: 'r1', attachLog, runCommand });
  assert.equal(uploads[1].monitoringContinues, true, 'github.lib then uses the "monitoring continues" footer, not "Now working session is ended"');
  assert.match(uploads[1].customTitle, /a recovery session continues the work/);
});

test('defaultAttachLog uploads in a child process and falls back in-process only when it cannot start', async () => {
  const inProcess = [];
  const runInProcess = async options => (inProcess.push(options), true);
  assert.equal(await defaultAttachLog({ logFile: 'a' }, { env: {}, runChild: async () => ({ started: true, ok: true }), runInProcess }), true);
  assert.equal(inProcess.length, 0);
  assert.equal(await defaultAttachLog({ logFile: 'b' }, { env: {}, runChild: async () => ({ started: true, ok: false, error: 'gh failed' }), runInProcess }), false);
  assert.equal(inProcess.length, 0, 'a child that ran and failed is not repeated inside the bot');
  assert.equal(await defaultAttachLog({ logFile: 'c' }, { env: {}, runChild: async () => ({ started: false, ok: false, error: 'ENOENT' }), runInProcess }), true);
  assert.equal(inProcess.length, 1);
  await defaultAttachLog({ logFile: 'd' }, { env: { [ATTACH_LOG_CHILD_ENV]: '0' }, runChild: async () => assert.fail('child disabled'), runInProcess });
  assert.equal(inProcess.length, 2);
});

test('attachLogInChildProcess passes serializable options on stdin and reads the result line', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-4261-attach-'));
  const entryPath = path.join(dir, 'entry.mjs');
  await fs.writeFile(entryPath, `let s='';for await (const c of process.stdin) s+=c;const o=JSON.parse(s);console.log('uploading '+o.logFile);console.log(${JSON.stringify(ATTACH_LOG_RESULT_PREFIX)}+JSON.stringify({ok:o.logFile==='x.log'&&!('log' in o)}));`);
  const lines = [];
  const result = await attachLogInChildProcess({ logFile: 'x.log', log: () => {}, verbose: false }, { entryPath, log: line => lines.push(line), heapMb: 64 });
  assert.deepEqual(result, { started: true, ok: true, error: null });
  assert.deepEqual(lines, ['uploading x.log']);
  const missing = await attachLogInChildProcess({ logFile: 'x.log' }, { execPath: path.join(dir, 'no-such-node') });
  assert.equal(missing.started, false);
  // An `error` after `spawn` (e.g. a failed kill) must not look like "never started",
  // or the caller would upload the same log a second time in-process.
  const { EventEmitter } = await import('node:events');
  const fake = Object.assign(new EventEmitter(), { stdin: { on() {}, end() {} } });
  const afterSpawn = attachLogInChildProcess({ logFile: 'x.log' }, { spawnImpl: () => fake, timeoutMs: 1000 });
  fake.emit('spawn');
  fake.emit('error', new Error('kill EPERM'));
  assert.equal((await afterSpawn).started, true);
  assert.deepEqual(Object.keys(serializableAttachOptions({ a: 1, f: () => {}, d: new Date(), o: { x: 1 }, u: undefined })), ['a', 'o']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('followUpStoppedDockerTask waits for the container to exit, then finalizes it once', async () => {
  const states = ['running', 'running', 'exited', 'exited'];
  const calls = [];
  let clock = 0;
  const done = await followUpStoppedDockerTask({
    entry: { sessionName: 's' },
    runner: {},
    inspect: async () => ({ state: states.shift() }),
    afterStop: async name => (calls.push(name), calls.length >= 2),
    delay: async ms => {
      clock += ms;
    },
    clock: () => clock,
    pollMs: 1000,
    maxWaitMs: 10_000,
  });
  assert.equal(done, true);
  assert.deepEqual(calls, ['s', 's'], 'retried until the monitor reports the completion handled');
  let gaveUp = 0;
  assert.equal(await followUpStoppedDockerTask({ entry: { sessionName: 's' }, runner: {}, inspect: async () => ({ state: 'running' }), afterStop: async () => assert.fail('still live'), delay: async ms => (gaveUp += ms), clock: () => gaveUp, pollMs: 1000, maxWaitMs: 5000 }), false);
});

test('monitor: a /stop is not "attemptRecovery: true", Telegram is told before the PR upload, and it can be finalized immediately', async () => {
  await initI18n('en');
  await preloadAllLocales();
  const sessionName = '93b8d1fd-0000-4000-8000-000000004261';
  const logPath = path.join(os.tmpdir(), `hive-mind-issue-4261-stop-${process.pid}.log`);
  await fs.writeFile(logPath, `📌 Session ID: aee647cd-1de5-4d31-bbce-9c18a72f59c1\n${CUT_OFF_LOG}\n`);
  const order = [];
  const events = [];
  const uploads = [];
  const bot = {
    telegram: {
      editMessageText: async (_chatId, messageId, _inline, message) => order.push({ kind: 'telegram', messageId, message }),
      sendMessage: async () => ({ chat: { id: 1 }, message_id: 2 }),
    },
  };
  const launches = [];
  const options = {
    statusProvider: async () => ({ exists: true, status: 'executed', exitCode: 137, oomKilled: true, isolation: 'docker', logPath }),
    exitFromLog: () => null,
    backendAlive: async () => false,
    dockerContainerSizeProvider: async () => null,
    readFile: async file => await fs.readFile(file, 'utf8'),
    lookupLinkedPullRequest: async () => null,
    lookupPullRequestState: async () => null,
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    isolationRunner: { generateSessionId: () => 'recovery-1', executeWithIsolation: async (...args) => (launches.push(args), { success: true }) },
    attachLog: async opts => (order.push({ kind: 'upload' }), uploads.push(opts), true),
    runCommand: async (_command, args) => {
      const body = await fs.readFile(args[args.indexOf('--body-file') + 1], 'utf8');
      order.push({ kind: 'comment', body });
      return { code: 0, stdout: `${PR_URL}#issuecomment-2`, stderr: '' };
    },
  };
  resetSessionMonitorForTests();
  setSessionLogger({ event: (type, data) => events.push({ type, data }) });
  try {
    trackSession(
      sessionName,
      {
        chatId: 1,
        messageId: 3842,
        startTime: new Date(Date.now() - STALE_EXECUTING_MIN_AGE_MS - 60_000),
        command: 'solve',
        tool: 'claude',
        isolationBackend: 'docker',
        sessionId: sessionName,
        logPath,
        locale: 'en',
        url: PR_URL,
        urlContext: { type: 'pull', owner: 'owner', repo: 'repo', number: 1138, normalized: PR_URL },
        args: [PR_URL, '--on-session-kill', 'resume', '--attach-logs'],
        oomEventObservedAt: OOM_AT,
        stopRequestedByUser: true,
        stopRequestedAt: STOP_AT,
      },
      false
    );
    // Not started yet: nothing to do immediately.
    assert.equal(await monitorSessionNow(sessionName, { reason: 'test' }), false);
    await monitorSessions(bot, false, options);

    const decision = events.find(event => event.type === 'session_kill_recovery_decision');
    assert.equal(decision.data.attemptRecovery, false);
    assert.equal(decision.data.stopRequestedByUser, true);
    assert.equal(events.find(event => event.type === 'session_kill_not_recovered')?.data.reason, 'stopped-by-user');
    assert.equal(launches.length, 0, 'a /stop is never restarted');

    const kinds = order.map(entry => entry.kind);
    assert.ok(kinds.indexOf('telegram') > -1 && kinds.indexOf('telegram') < kinds.indexOf('upload'), `Telegram first, then the log upload: ${kinds.join(',')}`);
    const telegram = order.find(entry => entry.kind === 'telegram' && entry.messageId === 3842).message;
    assert.match(telegram, /Uncommitted work left behind/);
    assert.doesNotMatch(telegram, /requested with CTRL\+C/);
    assert.equal(uploads[0].customTitle, '📎 Working-session log (stopped by operator with /stop)');
    const notice = order.find(entry => entry.kind === 'comment' && entry.body.includes('hive-mind:session-kill-notice')).body;
    assert.match(notice, /Stop requested at:\*\* 2026-12-09T18:00:14\.000Z/);
    assert.doesNotMatch(notice, /Detected at/);
  } finally {
    setSessionLogger(null);
    resetSessionMonitorForTests();
    await fs.rm(logPath, { force: true });
  }
});
