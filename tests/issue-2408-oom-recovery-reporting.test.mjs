/**
 * @hive-mind-test-suite default,pr-essential
 * Issue #2408 (link-foundation/meta-language#196): an OOM recovery that was actually running was
 * reported as "❌ Work session failed (exit code: 1)" while `/queue` still listed the task, the
 * pull request received six duplicate notice pairs, one of them with "[object Object]" as the
 * resume command, and the queue counted only the recovery session's time.
 *
 * Root causes covered here:
 *   1. overlapping 30 s monitor ticks ran the same completion several times; the later ones found
 *      the recovery budget spent and overwrote "recovering" with "failed";
 *   2. the first poll after an ordinary exit 1 (no footer yet) was classified "killed: OOM";
 *   3. a deliberate solve stop ("Auto-restart limit reached") spent the OOM recovery budget;
 *   4. the default budget (1) could not recover a second OOM in a long run;
 *   5. a tool process SIGKILLed inside the container (exit 137) stopped the solve loop;
 *   6. the queue and the headline did not show the total time or the recovery count.
 */
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readSessionExitFromLog } from '../src/lib/docker/isolation/parsers.mjs';
import { prepareRecoveryWorkspace } from '../src/recovery/workspace.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initI18n, preloadAllLocales, t } from '../src/lib/i18n/i18n.mjs';
import { monitorSessions, resetSessionMonitorForTests, setSessionLogger, trackSession, STALE_EXECUTING_MIN_AGE_MS } from '../src/lib/sessions/monitor/index.mjs';
import { resolveOomKilledState } from '../src/lib/sessions/monitor/oom.mjs';
import { buildKillRecoveryNotice } from '../src/lib/sessions/kill/recovery.mjs';
import { recoverKilledSession, collectPreviousExecutionUuids } from '../src/lib/sessions/kill/resume.mjs';
import { resolveSessionKillResumeAttempts, DEFAULT_SESSION_KILL_RESUME_ATTEMPTS } from '../src/lib/sessions/kill/policy.mjs';
import { formatSessionCompletionMessage } from '../src/lib/logging/work-session-formatting.mjs';
import { collectExecutingItems, formatQueueExecutingItems } from '../src/lib/telegram/solve/queue.helpers.mjs';
import { findDeliberateSolveStop, detectDeliberateSolveStop } from '../src/lib/sessions/kill/attribution.mjs';
import { isToolProcessKilled, resumeAfterToolKill, buildToolKillWarningComment, TOOL_KILL_RESUME_FEEDBACK } from '../src/lib/cli/solve/tool-kill-resume.mjs';
import { recordToolCommentPosted, resetTrackedToolCommentIds } from '../src/lib/github/comments/tool-comments.mjs';
import { resolvePreExitFailureNotificationTarget } from '../src/lib/cli/solve/pre-pr-failure-notifier.mjs';

const PR_URL = 'https://github.com/link-foundation/meta-language/pull/196';
const pullContext = { type: 'pull', owner: 'link-foundation', repo: 'meta-language', number: 196, normalized: PR_URL };
const TOOL_SESSION = '85671f31-4459-422e-8fef-04ee03fd3aa0';

async function writeLog(name, text) {
  const logPath = path.join(os.tmpdir(), `hive-mind-issue-2408-${name}-${process.pid}.log`);
  await fs.writeFile(logPath, text);
  return logPath;
}

function makeSessionInfo(sessionName, logPath) {
  return {
    chatId: 4242,
    messageId: 77,
    startTime: new Date(Date.now() - STALE_EXECUTING_MIN_AGE_MS - 60_000),
    command: 'solve',
    tool: 'claude',
    isolationBackend: 'docker',
    sessionId: sessionName,
    logPath,
    locale: 'en',
    url: PR_URL,
    urlContext: { ...pullContext },
    args: [PR_URL, '--on-session-kill', 'resume'],
    oomEventObservedAt: '2026-10-02T10:02:24.000Z',
  };
}

function makeHarness(statusProvider) {
  const edits = [];
  const comments = [];
  const launches = [];
  const bot = {
    telegram: {
      editMessageText: withEditReceipt(async (_chatId, messageId, _inline, message) => edits.push({ messageId, message })),
      sendMessage: async () => ({ chat: { id: 4242 }, message_id: 1 }),
    },
  };
  let counter = 0;
  const options = {
    statusProvider,
    exitFromLog: () => null,
    backendAlive: async () => false,
    dockerContainerSizeProvider: async () => null,
    readFile: async file => await fs.readFile(file, 'utf8'),
    lookupIssue: async () => null,
    lookupLinkedPullRequest: async () => null,
    lookupPullRequestState: async () => null, // #2498: offline — the real pull request may have merged since
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    isolationRunner: {
      generateSessionId: () => `recovery-${++counter}`,
      executeWithIsolation: async (...args) => {
        launches.push(args);
        // Hold the launch long enough for the next tick to overlap with it.
        await new Promise(resolve => setTimeout(resolve, 50));
        return { success: true };
      },
    },
    runCommand: async (_command, args) => {
      const editing = args.includes('--input');
      const payload = await fs.readFile(args[args.indexOf(editing ? '--input' : '--body-file') + 1], 'utf8');
      comments.push(editing ? JSON.parse(payload).body : payload);
      const commentId = args.includes('--input') ? args[1].split('/').at(-1) : comments.length;
      return { code: 0, stdout: `${PR_URL}#issuecomment-` + commentId, stderr: '' };
    },
  };
  return { bot, edits, comments, launches, options };
}

test('overlapping monitor ticks recover a killed session once and report it once', async () => {
  await initI18n('en');
  await preloadAllLocales();
  const sessionName = '2b185a46-0000-4000-8000-000000002408';
  const logPath = await writeLog('overlap', `📌 Session ID: ${TOOL_SESSION}\n`);
  const { bot, edits, comments, launches, options } = makeHarness(async id => (id === sessionName ? { exists: true, status: 'executed', exitCode: 137, oomKilled: true, isolation: 'docker', logPath } : { exists: true, status: 'executing', isolation: 'docker' }));
  resetSessionMonitorForTests();
  try {
    trackSession(sessionName, makeSessionInfo(sessionName, logPath), false);
    // setInterval fires every 30 s whether or not the previous tick finished.
    await Promise.all([monitorSessions(bot, false, options), monitorSessions(bot, false, options), monitorSessions(bot, false, options)]);

    assert.equal(launches.length, 1, 'exactly one recovery session is started');
    assert.equal(comments.filter(body => body.includes('<!-- hive-mind:session-kill-notice -->')).length, 0, 'no second launch notice after the lifecycle update');
    assert.match(comments[0], /⚠️ Solution Draft Log/);
    assert.match(comments.at(-1), /AI Work Session Started[\s\S]*Attempt 2 · running/);
    assert.doesNotMatch(comments.join('\n'), /Kill diagnostics/);
    assert.doesNotMatch(comments[0], /\[object Object\]/);
    const completions = edits.filter(edit => edit.messageId === 77 && edit.message.includes('Work session still in progress'));
    assert.equal(completions.length, 1, 'the Telegram message is completed once');
    assert.doesNotMatch(completions[0].message, /Work session failed/);
    assert.match(completions[0].message, /^⚠️ /, 'a running recovery is a warning, not a failure');
    assert.match(completions[0].message, /automatic recoveries: 1/);
  } finally {
    resetSessionMonitorForTests();
    await fs.rm(logPath, { force: true });
  }
});

test('an exit 1 with the OOM flag and no footer yet is a survived OOM event, not a kill', async () => {
  const info = { isolationBackend: 'docker', sessionId: 's' };
  const state = await resolveOomKilledState('s', info, { status: 'executed', exitCode: 1, oomKilled: true, logPath: '/nonexistent' }, { exitFromLog: () => null, backendAlive: async () => false });
  assert.equal(state.status, 'failed');
  assert.equal(state.exitCode, 1);
  assert.equal(state.running, false);
  assert.ok(info.oomEventObservedAt, 'the OOM event is remembered for the completion report');

  const killed = await resolveOomKilledState('s', { isolationBackend: 'docker' }, { status: 'executed', exitCode: 137, oomKilled: true }, { exitFromLog: () => null, backendAlive: async () => false });
  assert.equal(killed.status, 'oom-killed', 'a real SIGKILL is still reported as an OOM kill (#2015)');
});

test('the still-alive OOM verbose line is printed once, not on every poll', async () => {
  const info = { isolationBackend: 'docker', sessionId: 's' };
  const lines = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  try {
    for (let i = 0; i < 3; i++) {
      await resolveOomKilledState('s', info, { status: 'executing', oomKilled: true }, { verbose: true, exitFromLog: () => null, backendAlive: async () => true });
    }
  } finally {
    console.log = original;
  }
  assert.equal(lines.filter(line => line.includes('backend is still alive')).length, 1);
});

test('the pull-request notice renders a resume command object, never "[object Object]"', () => {
  const notice = buildKillRecoveryNotice({ exitCode: 1, sessionName: 's', oomEventOnly: true, resumeCommand: { binary: 'solve', args: [PR_URL, '--resume', TOOL_SESSION], display: `solve ${PR_URL} --resume ${TOOL_SESSION}` } });
  assert.doesNotMatch(notice, /\[object Object\]/);
  assert.match(notice, new RegExp(`--resume ${TOOL_SESSION}`));
});

test('a repeated completion for an already-recovered session does not start another one', async () => {
  let launches = 0;
  const runner = { generateSessionId: () => 'new', executeWithIsolation: async () => (launches++, { success: true }) };
  const sessionInfo = { killRecoverySessionId: 'recovery-1', killRecoveryAttempts: 1, args: [PR_URL] };
  const result = await recoverKilledSession({ sessionName: 's', sessionInfo, killed: true, env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' }, runner, trackSession: () => {} });
  assert.equal(result.resumed, true);
  assert.equal(result.reason, 'already-recovered');
  assert.equal(result.sessionId, 'recovery-1');
  assert.equal(launches, 0);
});

test('a second OOM in a long run can still be recovered by default', () => {
  assert.equal(DEFAULT_SESSION_KILL_RESUME_ATTEMPTS, 5);
  assert.equal(resolveSessionKillResumeAttempts({ argv: {}, env: {} }), 5);
  assert.equal(resolveSessionKillResumeAttempts({ argv: {}, env: { HIVE_MIND_SESSION_KILL_RESUME_ATTEMPTS: '1' } }), 1, 'the old behaviour stays one setting away');
});

test('a deliberate solve stop after an OOM event is reported, not recovered', async () => {
  assert.deepEqual(findDeliberateSolveStop('…\n❌ Auto-restart limit reached after 5 iterations - the blocker was never resolved.\n=== Container post-mortem ===\nExit Code: 1\n')?.reason, 'auto-restart-limit');
  assert.equal(findDeliberateSolveStop('error: could not compile\nExit Code: 1\n'), null);

  await initI18n('en');
  const sessionName = '6bf35d99-0000-4000-8000-000000002408';
  const logPath = await writeLog('deliberate', `📌 Session ID: ${TOOL_SESSION}\n❌ Auto-restart limit reached after 5 iterations - the blocker was never resolved.\n❌ Auto-restart limit reached\nExit Code: 1\n`);
  assert.equal((await detectDeliberateSolveStop(logPath))?.reason, 'auto-restart-limit', 'the real log tail reader finds the marker');
  const { bot, edits, comments, launches, options } = makeHarness(async () => ({ exists: true, status: 'executed', exitCode: 1, oomKilled: true, isolation: 'docker', logPath }));
  resetSessionMonitorForTests();
  try {
    trackSession(sessionName, makeSessionInfo(sessionName, logPath), false);
    await monitorSessions(bot, false, options);
    assert.equal(launches.length, 0, 'the OOM recovery budget is not spent on a deliberate stop');
    assert.equal(edits.length, 1);
    assert.match(edits[0].message, /^❌ \*Work session failed/);
    assert.match(edits[0].message, /container OOM event/, 'the OOM event is still reported as a warning');
    assert.match(edits[0].message, /solve stopped on its own/);
    assert.equal(comments.length, 1);
  } finally {
    resetSessionMonitorForTests();
    await fs.rm(logPath, { force: true });
  }
});

test('the 2026-10-03 rerun: the real "Auto-restart 5/5 - limit reached" log tail is reported once, never recovered', async () => {
  // Same pull request, solve v2.33.7, before this fix: exit 1 + sticky OOMKilled
  // after "❌ Auto-restart limit reached" was recovered as an OOM kill, three
  // more ticks posted three more notices, and the recovery kept working under
  // a fresh auto-restart budget while Telegram said "❌ failed".
  await initI18n('en');
  const fixture = new URL('../docs/case-studies/issue-2408/logs/solve-log-7edfe0cf-auto-restart-limit-tail.txt', import.meta.url);
  const tail = await fs.readFile(fixture, 'utf8');
  assert.equal(findDeliberateSolveStop(tail)?.reason, 'auto-restart-limit');
  const sessionName = '7edfe0cf-a4a0-47f5-bd68-a9b93b4dc18c';
  // The real 66 MB log names the Claude session near its start.
  const logPath = await writeLog('rerun-2026-10-03', `📌 Session ID: ${TOOL_SESSION}\n${tail}`);
  const { bot, edits, comments, launches, options } = makeHarness(async () => ({ exists: true, status: 'executed', exitCode: 1, oomKilled: true, isolation: 'docker', logPath }));
  resetSessionMonitorForTests();
  const events = [];
  setSessionLogger({ event: (type, data) => events.push({ type, data }) });
  try {
    trackSession(sessionName, { ...makeSessionInfo(sessionName, logPath), oomEventObservedAt: '2026-10-02T16:55:17.158Z' }, false);
    await Promise.all([monitorSessions(bot, false, options), monitorSessions(bot, false, options), monitorSessions(bot, false, options), monitorSessions(bot, false, options)]);
    assert.equal(launches.length, 0, 'no recovery session is started after a deliberate stop');
    assert.equal(comments.length, 1, 'one pull-request notice, not four');
    assert.match(comments[0], /No replacement session was launched|solve stopped on its own/);
    const completions = edits.filter(edit => edit.messageId === 77);
    assert.equal(completions.length, 1, 'the Telegram message is completed once');
    assert.match(completions[0].message, /solve stopped on its own/);
    // The session log records why nothing was restarted, for the next investigation.
    const decisions = events.filter(event => event.type === 'session_kill_recovery_decision');
    assert.equal(decisions.length, 1, 'one recovery decision is logged');
    assert.equal(decisions[0].data.deliberateStop, 'auto-restart-limit');
    assert.equal(decisions[0].data.attemptRecovery, false);
  } finally {
    resetSessionMonitorForTests();
    await fs.rm(logPath, { force: true });
  }
});

test('the headline says how many automatic recoveries the work needed', async () => {
  await initI18n('en');
  const base = { sessionName: 'root', observedEndTime: new Date(15 * 3600_000) };
  const recovered = formatSessionCompletionMessage({ ...base, sessionInfo: { startTime: new Date(10 * 3600_000), rootStartTime: new Date(0), rootSessionName: 'root', killRecoveryResumed: true, killRecoveryAttempts: 2 }, exitCode: 0 });
  assert.match(recovered, /^⚠️ \*Work session finished successfully after automatic recovery \(automatic recoveries: 2\)\*/);
  assert.match(recovered, /⏱️ Duration: 15h/, 'the duration covers the whole work (10h + 5h)');

  const failedAfter = formatSessionCompletionMessage({ ...base, sessionInfo: { startTime: new Date(0), killRecoveryResumed: true, killRecoveryAttempts: 3 }, exitCode: 1 });
  assert.match(failedAfter, /^❌ \*Work session failed.*\(automatic recoveries: 3\)\*/);

  const plain = formatSessionCompletionMessage({ ...base, sessionInfo: { startTime: new Date(0) }, exitCode: 0 });
  assert.match(plain, /^✅ \*Work session finished successfully\*/);
  assert.doesNotMatch(plain, /automatic recoveries/);

  await preloadAllLocales();
  for (const locale of ['en', 'ru', 'hi', 'zh']) {
    for (const key of ['telegram.work_session_recovered', 'telegram.work_session_recoveries']) {
      const value = t(key, { count: 2 }, { locale });
      assert.ok(value && !value.includes('telegram.'), `${locale} ${key}: ${value}`);
    }
  }
});

test('the queue shows the total active time of recovered work and its recovery count', () => {
  const now = Date.parse('2026-10-02T13:00:00Z');
  const items = collectExecutingItems({
    tool: 'claude',
    now,
    sessionItems: [{ sessionName: 'recovery-1', url: PR_URL, tool: 'claude', startTime: new Date(now - 5 * 3600_000), rootStartTime: new Date(now - 15 * 3600_000), recoveries: 1 }],
  });
  assert.equal(items[0].waitMs, 15 * 3600_000);
  const text = formatQueueExecutingItems({ items, locale: 'en' });
  assert.match(text, /15h/);
  assert.match(text, /🔁 1/);
});

test('a tool process killed by SIGKILL resumes its own session in-process, with a warning', async () => {
  const killed = { success: false, sessionId: TOOL_SESSION, errorInfo: { exitCode: 137, message: 'Claude command failed with exit code 137' } };
  assert.equal(isToolProcessKilled(killed), true);
  assert.equal(isToolProcessKilled({ success: false, errorInfo: { exitCode: 1 } }), false);
  assert.equal(isToolProcessKilled({ success: false, limitReached: true, errorInfo: { exitCode: 137 } }), false);

  const runs = [];
  const posted = [];
  const result = await resumeAfterToolKill({
    toolResult: killed,
    argv: { tool: 'claude' },
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    runIteration: async params => (runs.push(params), { success: true, sessionId: TOOL_SESSION }),
    $: () => {},
    owner: 'link-foundation',
    repo: 'meta-language',
    prNumber: 196,
    postComment: async params => posted.push(params.body),
  });
  assert.equal(result.toolResult.success, true);
  assert.equal(result.attemptsUsed, 1);
  assert.equal(runs[0].argv.resume, TOOL_SESSION, 'the same AI session is resumed');
  assert.deepEqual(runs[0].feedbackLines, [TOOL_KILL_RESUME_FEEDBACK]);
  assert.match(posted[0], /^## ⚠️ /);
  assert.match(posted[0], /automatically resuming/);

  // A process that keeps getting killed stops at the budget, and says so.
  let calls = 0;
  const exhausted = await resumeAfterToolKill({ toolResult: killed, argv: { tool: 'claude' }, env: { HIVE_MIND_SESSION_KILL_RESUME_ATTEMPTS: '2', HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' }, runIteration: async () => (calls++, killed), postComment: async () => {} });
  assert.equal(calls, 2);
  assert.equal(exhausted.toolResult.success, false);
  assert.match(buildToolKillWarningComment({ resuming: false, maxAttempts: 2 }), /budget \(2\) is spent/);
});

test('a fresh recovery launch keeps pointing at the earlier execution logs', async () => {
  await initI18n('en');
  assert.deepEqual(collectPreviousExecutionUuids({ executionUuid: '0760afb4' }, '88951cec'), ['0760afb4']);
  assert.deepEqual(collectPreviousExecutionUuids({ executionUuid: '88951cec', previousExecutionUuids: ['0760afb4'] }, 'c0ffee00'), ['0760afb4', '88951cec']);
  assert.deepEqual(collectPreviousExecutionUuids({ executionUuid: '0760afb4' }, '0760afb4'), [], 'an in-place resume keeps one log');

  const message = formatSessionCompletionMessage({ sessionName: '2b185a46', observedEndTime: new Date(3600_000), sessionInfo: { startTime: new Date(0), rootSessionName: '6bf35d99', executionUuid: '88951cec', previousExecutionUuids: ['0760afb4'], killRecoveryResumed: true, killRecoveryAttempts: 1 }, exitCode: 0 });
  assert.match(message, /🆔 Execution: `88951cec`/);
  assert.doesNotMatch(message, /0760afb4|6bf35d99/);
});

test('the exit notifier does not post a second failure report after the loop posted one', () => {
  // 13:41:15 the auto-restart loop posted comment 5953703216 ("🚨 Solution Draft Failed …
  // exit code 137"); 13:44:24 solve 2.33.2's exit notifier posted 5953753740 for the same
  // failure. The #2397 guard (v2.33.5+) now recognises the first report.
  resetTrackedToolCommentIds();
  const globalState = { owner: 'link-foundation', repo: 'meta-language', prNumber: 196 };
  assert.ok(resolvePreExitFailureNotificationTarget({ code: 1, globalState }), 'nothing posted yet: the notifier reports');
  recordToolCommentPosted({ owner: 'link-foundation', repo: 'meta-language', targetNumber: 196, commentId: '5953703216', body: '## 🚨 Solution Draft Failed\nThe automated solution draft encountered an error:\n```\nCLAUDE execution failed with Claude command failed with exit code 137\n```' });
  assert.equal(resolvePreExitFailureNotificationTarget({ code: 1, globalState }), null);
  resetTrackedToolCommentIds();
});

for (const shared of [false, true])
  test('#4421 consecutive main OOMs close each recovery before the next, preserving separate PR warnings and logs with ' + (shared ? 'shared' : 'legacy') + ' UUIDs', { timeout: 15000 }, async t => {
    await initI18n('en');
    const root = 'd3e61a65-6503-4e6b-90d7-ce48bcc13a3c';
    const executionUuid = shared ? root : '54d22ce2-93e7-4052-b2b6-3e59bbcc61cc';
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hm-4421-'));
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
    const logPath = await writeLog('chain', '');
    resetSessionMonitorForTests();
    t.after(async () => {
      resetSessionMonitorForTests();
      await fs.rm(logPath, { force: true });
      await fs.rm(dir, { recursive: true, force: true });
    });
    git('init', '-q');
    await fs.writeFile(path.join(dir, 'file'), 'original');
    git('add', 'file');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
    const cards = new Map(),
      attachments = [],
      lifecycle = [],
      restarts = [];
    let exitCode;
    const { bot, options } = makeHarness(async () => ({ exists: true, status: exitCode === null ? 'executing' : 'executed', exitCode, exitEvidence: { mainOom: exitCode === 137 }, cgroupMemory: { oomKills: 0, oomEvents: 0, limitBytes: 2079809536 }, isolation: 'docker', logPath, uuid: executionUuid }));
    let telegramFailed = false;
    bot.telegram.editMessageText = withEditReceipt(async (_chat, _id, _inline, message) => {
      if (!telegramFailed && message.includes('Work session still in progress')) {
        telegramFailed = true;
        throw new Error('Telegram unavailable after launch');
      }
    });
    options.exitFromLog = readSessionExitFromLog;
    options.backendAlive = async () => exitCode === null;
    options.runCommand = async (_, args) => {
      if (args[1] === 'user') return { code: 0, stdout: '42' };
      if (args.includes('--paginate')) return { code: 0, stdout: '' };
      // The first successful publication can be the accepted-launch edit,
      // after trackSession has already registered the replacement.
      if (!restarts.length) return { code: 1, stderr: 'GitHub unavailable' };
      const patch = args.includes('--input');
      const id = patch ? Number(args[1].split('/').at(-1)) : cards.size + 1;
      const payload = await fs.readFile(args[args.indexOf(patch ? '--input' : '--body-file') + 1], 'utf8');
      cards.set(id, patch ? JSON.parse(payload).body : payload);
      return { code: 0, stdout: PR_URL + '#issuecomment-' + id };
    };
    options.attachLog = async ({ logFile, customTitle, monitoringContinues }) => {
      attachments.push({ text: await fs.readFile(logFile, 'utf8'), customTitle, monitoringContinues });
      return true;
    };
    Object.assign(options.isolationRunner, {
      listRunningDockerNames: async () => [],
      checkDockerContainerExists: async name => name === root,
      inspectDockerTaskLaunch: async () => ({ commandHandoff: true }),
      resumeIsolatedSession: async (id, { command }) => {
        restarts.push(command);
        await fs.appendFile(logPath, 'new process output\n');
        return { success: true, sessionName: root, mode: 'docker-start', uuid: id };
      },
    });
    setSessionLogger({
      event: (type, data) => {
        if (type === 'session_recovery_lifecycle') lifecycle.push(data);
      },
    });
    const info = makeSessionInfo(root, logPath);
    trackSession(root, { ...info, executionUuid, args: [...info.args, '--attach-logs'], oomEventObservedAt: undefined }, false);
    for (let n = 1; n <= 4; n++) {
      await fs.appendFile(logPath, `2026-12-21T18:26:40.506996429Z 📂 Working directory:        ${dir}\nexecution-${n}\n📌 Session ID: ${TOOL_SESSION}\n`);
      exitCode = null;
      await monitorSessions(bot, false, options);
      if (n === 3) {
        await fs.writeFile(path.join(dir, 'file'), 'staged');
        git('add', 'file');
        await fs.writeFile(path.join(dir, 'file'), 'unstaged');
        await fs.writeFile(path.join(dir, 'new'), 'untracked');
        await fs.writeFile(path.join(dir, '.git/index.lock'), 'partial');
      }
      exitCode = n === 4 ? 1 : 137;
      await fs.appendFile(logPath, `==========\nFinished: 2026-12-21 18:26:55.147\nExit Code: ${exitCode}\n`);
      await Promise.all([monitorSessions(bot, false, options), monitorSessions(bot, false, options)]);
      assert.equal(restarts.length, Math.min(n, 3));
      assert.equal(telegramFailed, true);
      assert.equal(attachments.length, restarts.length, 'Telegram failure must not interrupt PR log publication');
      if (n === 3) {
        assert.throws(() => git('checkout', '-q', git('branch', '--show-current')), /index\.lock.*File exists/);
        const ref = await prepareRecoveryWorkspace(dir);
        git('checkout', '-q', git('branch', '--show-current'));
        assert.equal(git('show', ref + '^2:file'), 'staged');
        assert.equal(git('show', ref + ':file'), 'unstaged');
        assert.equal(git('show', ref + ':new'), 'untracked');
        assert.equal(git('show', ':file'), 'staged');
        assert.equal(await fs.readFile(path.join(dir, 'file'), 'utf8'), 'unstaged');
        assert.equal(await fs.readFile(path.join(dir, 'new'), 'utf8'), 'untracked');
      }
    }
    assert.deepEqual(
      lifecycle.filter(e => e.phase === 'waiting' || e.outerTerminal).map(e => [e.attempt, e.phase, e.exitCode]),
      [
        [1, 'waiting', null],
        [1, 'superseded', 137],
        [2, 'waiting', null],
        [2, 'superseded', 137],
        [3, 'waiting', null],
        [3, 'failed', 1],
      ]
    );
    assert.match(restarts[2], /HIVE_MIND_KILL_RECOVERY/);
    assert.equal(cards.size, 6);
    assert.equal(attachments.length, 3);
    for (const [index, attachment] of attachments.entries()) {
      const n = index + 1;
      assert.deepEqual(attachment.text.match(/execution-\d/g), ['execution-' + n]);
      assert.doesNotMatch(attachment.text, /new process output\s*$/);
      assert.equal(attachment.monitoringContinues, true);
      assert.match(attachment.customTitle, /⚠️ Solution Draft Log.*OOM.*137/);
      assert.match(cards.get(2 * n - 1), /⚠️ Solution Draft Log[\s\S]*cgroup OOM killer terminated the main process/);
      assert.match(cards.get(2 * n), /AI Work Session Started/);
      assert.ok(cards.get(2 * n).includes('#issuecomment-' + (2 * n - 1) + ')'));
      assert.match(cards.get(2 * n), n === 3 ? /ended with exit code 1\./ : /ended with exit code 137/);
    }
  });

test('the monitor keeps a resource wait on Telegram and only publishes a start after admission', async t => {
  await initI18n('en');
  resetSessionMonitorForTests();
  const name = '2b185a46-0000-4000-8000-000000003530';
  const logPath = await writeLog('deferred', `📌 Session ID: ${TOOL_SESSION}\n`);
  t.after(async () => {
    resetSessionMonitorForTests();
    await fs.rm(logPath, { force: true });
  });
  const { bot, edits, comments, launches, options } = makeHarness(async id => (id === name ? { exists: true, status: 'executed', exitCode: 137, oomKilled: true, isolation: 'docker', logPath } : { exists: true, status: 'executing', isolation: 'docker' }));
  let now = Date.now();
  options.recoveryNow = () => now;
  options.readRecoveryMemory = async () => ({ success: true, memory: { usedRatio: 0.1 } });
  options.recoveryQueue = { reserveStartSlot: async () => ({ startReserved: true }) };
  trackSession(name, makeSessionInfo(name, logPath));
  await monitorSessions(bot, false, options);
  assert.equal(launches.length, 0);
  assert.equal(comments.length, 1);
  assert.match(comments[0], /Solution Draft Log/);
  assert.ok(
    edits.some(edit => /Recovery scheduled.*attempt 1/.test(edit.message)),
    JSON.stringify(edits)
  );
  now += 30000;
  await monitorSessions(bot, false, options);
  assert.equal(launches.length, 1);
  assert.equal(comments.filter(body => body.includes('AI Work Session Started')).length, 1);
});

test('a surviving kill first discovered after Ready to merge stays in Telegram with its count', async t => {
  await initI18n('en');
  resetSessionMonitorForTests();
  const name = '2b185a46-0000-4000-8000-000000002809';
  const logPath = await writeLog('late-kills', 'finished\n');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ready-receipt-'));
  const previous = process.env.HIVE_MIND_SOLVE_LOCKS;
  process.env.HIVE_MIND_SOLVE_LOCKS = root;
  t.after(async () => {
    resetSessionMonitorForTests();
    if (previous === undefined) delete process.env.HIVE_MIND_SOLVE_LOCKS;
    else process.env.HIVE_MIND_SOLVE_LOCKS = previous;
    await fs.rm(logPath, { force: true });
    await fs.rm(root, { recursive: true, force: true });
  });
  const { beginDecision, persistDecision } = await import('../src/recovery/terminal.mjs');
  const { bot, edits, comments, launches, options } = makeHarness(async () => ({ exists: true, status: 'executed', exitCode: 0, oomKilled: true, isolation: 'docker', cgroupMemory: { oomKills: 2 }, logPath }));
  options.lookupIssue = async () => 'https://github.com/link-foundation/meta-language/issues/195';
  const info = makeSessionInfo(name, logPath);
  beginDecision({ provider: 'github', session: name, owner: pullContext.owner, repo: pullContext.repo, prNumber: 196 });
  await persistDecision({ success: true, reason: 'mergeable', checkedHeadSha: 'a'.repeat(40) });
  trackSession(name, info);
  await monitorSessions(bot, false, options);
  assert.equal(launches.length, 0);
  assert.deepEqual(comments, []);
  assert.match(edits.at(-1).message, /Cgroup OOM kills: 2/);
});
