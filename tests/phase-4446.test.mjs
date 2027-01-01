// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { currentProgress } from '../src/lib/sessions/current-progress.mjs';
import { collectExecutingItems, formatQueueToolSection } from '../src/lib/telegram/solve/queue.helpers.mjs';
test('nested wait survives a pending edit and remains separate from executing capacity', () => {
  const info = { fixProgress: { event: { phase: 'solving', at: '2026-01-01' } }, solveProgress: { event: { phase: 'uploading-log', at: '2026-01-02' }, pending: { phase: 'verifying', at: '2026-01-03' } } };
  const progress = currentProgress(JSON.parse(JSON.stringify(info)));
  assert.equal(progress.phase, 'verifying');
  const executing = collectExecutingItems({ sessionItems: [{ sessionName: 'c', url: 'https://github.com/a/b', progress }], tool: 'claude' });
  const text = formatQueueToolSection({ tool: 'claude', executing, pendingItems: [], completed: [], failed: [], labels: { processing: 'Executing', waiting: 'Waiting' } });
  assert.match(text, /Waiting/);
  assert.doesNotMatch(text, /Executing/);
  assert.equal(currentProgress({ ...info, completionStatus: 'failed' }).phase, 'failed');
});

import { serializeSessionInfo, deserializeSessionInfo } from '../src/lib/sessions/store.mjs';
import { solveProgressLogLine, reportSolveProgress } from '../src/lib/cli/solve/progress.mjs';
import { sessionToTask } from '../src/lib/telegram/state/instance-state.mjs';
import { buildUsageLimitSummary } from '../src/lib/github/index.mjs';

test('nested solve waits survive Telegram 429, restart, an old upload and log rollover', async () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const at = delta => new Date(now + delta).toISOString();
  let sessionInfo = { command: 'fix', chatId: 4, messageId: 5, logPath: 'unused', fixProgress: { event: { phase: 'solving', at: at(-5000) } } };
  const edits = [];
  const report = (tail, delta = 0) =>
    reportSolveProgress({
      sessionInfo,
      bot: { telegram: {} },
      now: now + delta,
      readTail: async () => tail,
      editMessage: async (_, chat, msg, inline, text) => {
        assert.equal(chat, 4);
        assert.equal(msg, 5);
        edits.push(text);
        if (edits.length === 2) throw new Error('429');
      },
    });
  const upload = solveProgressLogLine({ phase: 'uploading-log', at: at(-4000) });
  await report(upload);
  const wait = { phase: 'verifying', provider: 'codex', since: at(0), at: at(0), nextCheck: at(60000) };
  await report(solveProgressLogLine(wait));
  sessionInfo = deserializeSessionInfo(serializeSessionInfo(sessionInfo));
  await report(upload, 100);
  await report('', 200);
  assert.equal(edits.length, 3);
  assert.match(edits.at(-1), /verified access/);
  assert.equal(sessionToTask('id', sessionInfo).phase, 'verifying');
  await report(solveProgressLogLine({ ...wait, at: at(60000), nextCheck: at(120000) }), 60000);
  assert.equal(edits.length, 3);
  assert.equal(sessionToTask('id', sessionInfo).nextCheck, at(120000));
  await report('', 800000);
  assert.match(edits.at(-1), /unknown/);
  await report(solveProgressLogLine({ phase: 'resuming', at: at(810000), reason: 'verified-access' }), 810000);
  assert.equal(currentProgress(sessionInfo).phase, 'resuming');
  await report(upload, 810000);
  assert.equal(currentProgress(sessionInfo).phase, 'resuming');
});
test('Codex notices protect session identity and distinguish early verification from nominal reset', () => {
  const notice = buildUsageLimitSummary({ toolName: 'Codex', sessionId: 'private-id', autoResumeMode: 'restart', isAutoResumeEnabled: true });
  assert.match(notice, /verified Codex access/);
  assert.match(notice, /fresh context/);
  assert.doesNotMatch(notice, /private-id|session stopped/);
});

import { reportGitHubDelivery } from '../src/lib/sessions/delivery.mjs';
test('unconfirmed GitHub delivery survives restart without masking a wait or forgetting last success', async () => {
  const now = Date.now();
  const lines = [];
  const info = { command: 'solve', chatId: 1, messageId: 2, logPath: 'unused' };
  const report = () =>
    reportSolveProgress({
      sessionInfo: info,
      bot: { telegram: {} },
      now,
      readTail: async () => lines.join('\n'),
      editMessage: async () => {
        throw Object.assign(new Error('400 message is not modified'), { response: { error_code: 400, description: 'Bad Request: message is not modified' } });
      },
    });
  const stamp = n => new Date(now - n).toISOString();
  lines.push(solveProgressLogLine({ phase: 'executing', at: stamp(4000) }));
  await report();
  reportGitHubDelivery(true, line => lines.push(line), now - 3000);
  lines.push(solveProgressLogLine({ phase: 'verifying', at: stamp(2000) }));
  reportGitHubDelivery(false, line => lines.push(line), now - 1000);
  await report();
  const task = sessionToTask('s', deserializeSessionInfo(serializeSessionInfo(info)));
  assert.equal(task.phase, 'verifying');
  assert.equal(task.lastExecutionAt, stamp(4000));
  assert.equal(task.deliveredAt, stamp(0));
  assert.equal(task.githubDelivery.state, 'unconfirmed');
  assert.equal(task.githubDelivery.deliveredAt, stamp(3000));
});

import { createCiProgressReporter, parseFixProgressEvent, formatFixProgressStatus } from '../src/lib/cli/fix/progress.mjs';

test('CI polls retain outstanding Dependabot numbers separately from pending workflows', () => {
  const messages = [];
  const report = createCiProgressReporter({ issueUrl: 'https://github.com/a/b/issues/4', branch: 'main', timeoutMs: 1800000, outstanding: [333], log: line => messages.push(line) });
  const pending = [{ name: 'lint', status: 'queued' }];
  report({ pending, waitedMs: 0 });
  report({ pending, waitedMs: 30000 });
  assert.equal(messages.length, 3);
  const event = parseFixProgressEvent(messages.join('\n'));
  assert.deepEqual(event.pending, pending);
  assert.deepEqual(event.outstanding, [333]);
  assert.match(formatFixProgressStatus(event), /#333/);
  assert.deepEqual(sessionToTask('id', { fixProgress: { event } }).outstanding, [333]);
});

import { reportLivePullRequestLink } from '../src/lib/sessions/live-pr-link.mjs';
test('a failed link redraw follows the newest worker phase after restart and respects flood control', async () => {
  let now = Date.now();
  const edits = [];
  const url = 'https://github.com/a/b/issues/3';
  let info = { command: 'solve', urlContext: { type: 'pull', normalized: 'https://github.com/a/b/pull/4' }, chatId: 2, messageId: 5, infoBlock: 'Pull request: https://github.com/a/b/pull/4' };
  const report = () =>
    reportLivePullRequestLink({
      sessionInfo: info,
      sessionName: 's',
      bot: { telegram: {} },
      now,
      lookupIssue: async () => url,
      editMessage: async (_, chat, msg, inline, text) => {
        assert.equal(chat, 2);
        assert.equal(msg, 5);
        edits.push(text);
        if (edits.length === 1) throw Object.assign(new Error('429'), { response: { error_code: 429, parameters: { retry_after: 120 } } });
        throw Object.assign(new Error('400 message is not modified'), { response: { error_code: 400, description: 'Bad Request: message is not modified' } });
      },
    });
  await report();
  info = deserializeSessionInfo(serializeSessionInfo(info));
  info.solveProgress = { phase: 'verifying', event: { phase: 'verifying', at: new Date(now).toISOString() }, header: 'Verifying access' };
  now += 61000;
  await report();
  assert.equal(edits.length, 1);
  now += 60000;
  await report();
  assert.equal(edits.length, 2);
  assert.match(edits[1], /Verifying access/);
  assert.deepEqual(
    edits[1].split('\n').filter(line => line.startsWith('Issue: ')),
    ['Issue: ' + url]
  );
  assert.equal(currentProgress(info).deliveredAt, new Date(now).toISOString());
  await report();
  assert.equal(edits.length, 2);
});

import { getLastSolveProgress, parseSolveProgressEvent, resetSolveProgressForTests } from '../src/lib/cli/solve/progress.mjs';
import { resumeAfterToolKill } from '../src/lib/cli/solve/tool-kill-resume.mjs';
test('delayed watcher output within one log tail cannot hide a more recent wait', () => {
  const newer = { phase: 'verifying', at: '2026-12-26T14:00:00.000Z' };
  const older = { phase: 'uploading-log', at: '2026-12-26T13:59:00.000Z' };
  assert.deepEqual(parseSolveProgressEvent([newer, older].map(solveProgressLogLine).join('\n')), newer);
  const events = [
    { ...newer, phase: 'waiting-for-ci' },
    { ...older, phase: 'solving' },
  ];
  assert.deepEqual(parseFixProgressEvent(events.map(e => '[HIVE-MIND FIX] ' + JSON.stringify(e)).join('\n')), events[0]);
});

test('in-process tool recovery records backoff before starting another execution', async t => {
  resetSolveProgressForTests();
  t.after(resetSolveProgressForTests);
  const events = [];
  const result = await resumeAfterToolKill({
    toolResult: { success: false, sessionId: 'private', errorInfo: { exitCode: 137 } },
    argv: { tool: 'claude' },
    env: {},
    random: () => 0.75,
    sleep: async () => events.push(getLastSolveProgress()),
    runIteration: async () => {
      events.push(getLastSolveProgress());
      return { success: true };
    },
  });
  assert.ok(result.resumed);
  assert.deepEqual(
    events.map(e => e?.phase),
    ['sleeping', 'executing']
  );
  assert.equal(Date.parse(events[0].nextCheck) - Date.parse(events[0].since), 75000);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('missing log has a bounded grace period and a delayed worker marker replaces it', async () => {
  const start = Date.parse('2026-12-25T12:00:00Z');
  for (const command of ['fix', 'solve']) {
    let sessionInfo = { command, chatId: 4, messageId: 5, logPath: 'missing', startTime: new Date(start) };
    const edits = [];
    const tick = (delta, tail = '') => reportSolveProgress({ bot: { telegram: {} }, sessionInfo, now: start + delta, readTail: async () => tail, editMessage: async (...args) => edits.push(args[4]) });
    await tick(1000);
    assert.match(edits[0], /Awaiting log/);
    sessionInfo = deserializeSessionInfo(serializeSessionInfo(sessionInfo));
    await tick(5000);
    await tick(120000);
    assert.equal(edits.length, 2);
    assert.equal(sessionToTask('s', sessionInfo).phase, 'unknown');
    await tick(130000, solveProgressLogLine({ phase: 'verifying', at: new Date(start + 2000).toISOString() }));
    assert.equal(currentProgress(sessionInfo).phase, 'verifying');
  }
});

test('progress honors Telegram retry_after across restart and coalesces newer status', async () => {
  const start = Date.now();
  let sessionInfo = { command: 'solve', chatId: 4, messageId: 5, logPath: 'unused' };
  const edits = [];
  const tick = (delta, phase) =>
    reportSolveProgress({
      bot: { telegram: {} },
      sessionInfo,
      now: start + delta,
      readTail: async () => (phase ? solveProgressLogLine({ phase, at: new Date(start + delta).toISOString() }) : ''),
      editMessage: async (...args) => {
        edits.push(args[4]);
        if (edits.length === 1) throw Object.assign(new Error('slow down'), { response: { error_code: 429, parameters: { retry_after: 100 } } });
      },
    });
  await tick(0, 'uploading-log');
  sessionInfo = deserializeSessionInfo(serializeSessionInfo(sessionInfo));
  await tick(30000, 'verifying');
  assert.equal(edits.length, 1);
  assert.equal(currentProgress(sessionInfo).phase, 'verifying');
  await tick(100000);
  assert.equal(edits.length, 2);
  assert.match(edits[1], /verified access/);
});

test('a transport message quoting an unchanged response cannot acknowledge progress', async () => {
  const now = Date.now();
  const sessionInfo = { command: 'solve', chatId: 1, messageId: 2, logPath: 'unused' };
  let attempts = 0;
  await reportSolveProgress({
    sessionInfo,
    bot: { telegram: {} },
    now,
    readTail: async () => solveProgressLogLine({ phase: 'executing', at: new Date(now).toISOString() }),
    editMessage: async () => {
      attempts++;
      throw new Error('400 message is not modified');
    },
  });
  assert.equal(attempts, 1);
  assert.equal(currentProgress(sessionInfo).deliveredAt, undefined);
});
