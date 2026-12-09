/**
 * Issue #4261, sections 6 and 7: a kill recovery of an issue run opened a
 * duplicate PR (#1138) while the monitor, Telegram and the PR comments stayed
 * pinned to the dead session's PR (#1137), and the lifecycle messages
 * mislabelled the killed session as the recovery session.
 *
 *   - the recovery command continues the PR the issue session already opened;
 *   - auto-continue no longer skips a placeholder PR whose session is dead (#4219);
 *   - the live PR link follows a different PR, also while a recovery owns the reply;
 *   - a fresh-fallback recovery does not inherit the dead session's scan offset
 *     or launch observations;
 *   - pre-launch lifecycle reports name the dead session as "Previous session",
 *     and the recovery heartbeat keeps why it ended.
 *
 * @hive-mind-test-suite default
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildResumeCommand, resolveContinuedPullRequestUrl } from '../src/session-resume.lib.mjs';
import { classifyPullRequestSession, classifySessionComment, detectDeadPullRequestSession } from '../src/solve.auto-continue.dead-session.lib.mjs';
import { removePullRequestLine, reportLivePullRequestLink } from '../src/session-live-pr-link.lib.mjs';
import { findLabeledSessionPullRequestUrl } from '../src/session-own-pr.lib.mjs';
import { formatRecoveryLifecycle, reportRecoveryLifecycle } from '../src/session-recovery-lifecycle.lib.mjs';
import { startKillRecoverySession } from '../src/session-kill-resume.lib.mjs';
import { KILL_RECOVERY_NOTICE_MARKER } from '../src/session-kill-recovery.lib.mjs';
import { AI_WORK_SESSION_COMPLETED_MARKER, AI_WORK_SESSION_STARTED_MARKER, RECOVERY_LIFECYCLE_MARKER } from '../src/tool-comments.lib.mjs';

const issue = 'https://github.com/o/r/issues/1135';
const pr1137 = 'https://github.com/o/r/pull/1137';
const pr1138 = 'https://github.com/o/r/pull/1138';

test('the recovery command continues the pull request the issue session opened', () => {
  const sessionInfo = { command: 'solve', url: issue, args: [issue, '--tool', 'claude', '--resume', 'old-id'], resolvedPullRequestUrl: pr1137 };
  const command = buildResumeCommand({ sessionInfo, lastSessionId: 'new-id' });
  assert.deepEqual(command.args, [pr1137, '--tool', 'claude', '--resume', 'new-id']);
  assert.equal(command.display, `solve ${pr1137} --tool claude --resume new-id`);
  // Reconstructed args (none persisted) are rewritten too.
  assert.deepEqual(buildResumeCommand({ sessionInfo: { url: issue, resolvedPullRequestUrl: `${pr1137}/` }, lastSessionId: 'x' }).args, [pr1137, '--resume', 'x']);
});

test('only a same-repository PR of an issue session replaces the URL', () => {
  assert.equal(resolveContinuedPullRequestUrl({ resolvedPullRequestUrl: 'https://github.com/other/r/pull/1137' }, issue), null);
  assert.equal(resolveContinuedPullRequestUrl({ resolvedPullRequestUrl: 'https://github.com/O/R/pull/1137' }, issue), 'https://github.com/O/R/pull/1137');
  assert.equal(resolveContinuedPullRequestUrl({}, issue), null);
  assert.equal(resolveContinuedPullRequestUrl({ resolvedPullRequestUrl: pr1138 }, pr1137), null, 'a PR session keeps its PR');
  assert.deepEqual(buildResumeCommand({ sessionInfo: { url: issue, args: [issue] }, lastSessionId: 'x' }).args, [issue, '--resume', 'x']);
});

test('auto-continue (#4219): the latest session comment decides whether a placeholder PR is dead', () => {
  const killed = `${KILL_RECOVERY_NOTICE_MARKER}\n## ❌ Working session was killed\n\nexit 137`;
  const restarting = `${KILL_RECOVERY_NOTICE_MARKER}\n## ⚠️ Working session restarted after a kill — outcome pending`;
  const started = `## 🤖 ${AI_WORK_SESSION_STARTED_MARKER}\n\nStarted at …`;
  assert.equal(classifySessionComment(killed), 'killed');
  assert.equal(classifySessionComment(restarting), 'recovering');
  assert.equal(classifySessionComment(`${RECOVERY_LIFECYCLE_MARKER}\n🔄 Recovery attempt launching`), 'recovering');
  assert.equal(classifySessionComment(started), 'start');
  assert.equal(classifySessionComment(`## ${AI_WORK_SESSION_COMPLETED_MARKER}`), 'completed');
  assert.equal(classifySessionComment('Thanks, looks good'), null);

  assert.deepEqual(classifyPullRequestSession([]), { dead: false, reason: 'no-session-comments', at: null });
  assert.deepEqual(
    classifyPullRequestSession([
      { created_at: '2026-01-01T15:00:00Z', body: started },
      { created_at: '2026-01-01T15:10:00Z', body: killed },
      { created_at: '2026-01-01T15:11:00Z', body: 'a human comment' },
    ]),
    { dead: true, reason: 'killed', at: '2026-01-01T15:10:00Z' }
  );
  // A newer session start, or a recovery underway, keeps the PR active.
  assert.equal(
    classifyPullRequestSession([
      { created_at: '2026-01-01T15:10:00Z', body: killed },
      { created_at: '2026-01-01T15:15:00Z', body: started },
    ]).dead,
    false
  );
  assert.equal(
    classifyPullRequestSession([
      { created_at: '2026-01-01T15:10:00Z', body: killed },
      { created_at: '2026-01-01T15:10:05Z', body: `${RECOVERY_LIFECYCLE_MARKER}\n⏳ Recovery scheduled` },
    ]).dead,
    false
  );
});

test('auto-continue (#4219): comments are fetched with one paginated gh call, failures keep the PR active', async () => {
  const calls = [];
  const lines = [{ created_at: '2026-01-01T15:10:00Z', body: `${KILL_RECOVERY_NOTICE_MARKER}\n## 🛑 Working session stopped by operator (/stop)` }].map(c => JSON.stringify(c));
  const tag = (strings, ...values) => {
    calls.push(strings.reduce((out, part, i) => out + part + (i < values.length ? values[i] : ''), ''));
    return Promise.resolve({ code: 0, stdout: `${lines.join('\n')}\nnot json\n` });
  };
  const options = [];
  const $ = opts => (options.push(opts), tag);
  assert.deepEqual(await detectDeadPullRequestSession({ $, owner: 'o', repo: 'r', prNumber: 1137 }), { dead: true, reason: 'killed', at: '2026-01-01T15:10:00Z' });
  assert.match(calls[0], /^gh api repos\/o\/r\/issues\/1137\/comments --paginate --jq /);
  assert.ok(options[0].signal instanceof AbortSignal, 'a hung gh cannot hold up solve');
  assert.equal(options[0].mirror, false, 'the comment bodies stay out of the attached log');
  assert.equal((await detectDeadPullRequestSession({ $: () => () => Promise.resolve({ code: 1, stdout: '' }), owner: 'o', repo: 'r', prNumber: 1 })).dead, false);
  assert.equal((await detectDeadPullRequestSession({ $: () => () => Promise.reject(new Error('network')), owner: 'o', repo: 'r', prNumber: 1 })).dead, false);
});

test('removePullRequestLine removes exactly the named PR line', () => {
  const block = `Issue: ${issue}\nPull request: ${pr1137}\nPull request: https://github.com/o/r/pull/11370\n\n🛠 Options`;
  assert.equal(removePullRequestLine(block, pr1137), `Issue: ${issue}\nPull request: https://github.com/o/r/pull/11370\n\n🛠 Options`);
  assert.equal(removePullRequestLine('', pr1137), '');
});

test('the live PR scan follows the most recent labelled PR', () => {
  const text = `📍 PR URL: ${pr1137}\n...\n📍 PR URL: ${pr1138}\n`;
  const ctx = { owner: 'o', repo: 'r' };
  assert.equal(findLabeledSessionPullRequestUrl(text, ctx), pr1137, 'default stays first-match');
  assert.equal(findLabeledSessionPullRequestUrl(text, ctx, { last: true }), pr1138);
});

test('a recovery that opened a different PR replaces the pinned PR line (also while a recovery owns the reply)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-mind-4261-pr-'));
  try {
    const logPath = path.join(dir, 'recovery.log');
    await fs.writeFile(logPath, `🔀 Creating PR...\n📍 PR URL:                 ${pr1138}\n`);
    const edits = [];
    const bot = { telegram: { editMessageText: async (_c, _m, _i, text) => edits.push(text) } };
    const sessionInfo = { command: 'solve', chatId: 1, messageId: 2, url: issue, urlContext: { owner: 'o', repo: 'r', number: 1135, type: 'issue' }, resolvedPullRequestUrl: pr1137, infoBlock: `Issue: ${issue}\nPull request: ${pr1137}\n\n🛠 Options: --tool claude`, livePullRequest: { offset: 0, shownUrl: pr1137 }, recoveryLifecycle: { phase: 'running' } };
    let persisted = 0;
    assert.equal(await reportLivePullRequestLink({ bot, sessionName: 'rec', sessionInfo, statusResult: { logPath }, persist: () => persisted++ }), pr1138);
    assert.equal(sessionInfo.resolvedPullRequestUrl, pr1138);
    assert.equal(sessionInfo.infoBlock, `Issue: ${issue}\nPull request: ${pr1138}\n\n🛠 Options: --tool claude`);
    assert.equal(edits.length, 0, 'the recovery lifecycle owns the Telegram reply; its next heartbeat shows the new line');
    assert.ok(persisted > 0);

    // Without a recovery, the reply is edited at once; the same URL again is a no-op.
    delete sessionInfo.recoveryLifecycle;
    sessionInfo.livePullRequest = { offset: 0, shownUrl: pr1137 };
    sessionInfo.infoBlock = `Issue: ${issue}\nPull request: ${pr1137}`;
    assert.equal(await reportLivePullRequestLink({ bot, sessionName: 'rec', sessionInfo, statusResult: { logPath } }), pr1138);
    assert.equal(edits.length, 1);
    assert.doesNotMatch(edits[0], /pull\/1137/);
    assert.match(edits[0], /pull\/1138/);
    sessionInfo.livePullRequest.offset = 0;
    assert.equal(await reportLivePullRequestLink({ bot, sessionName: 'rec', sessionInfo, statusResult: { logPath } }), null);
    assert.equal(edits.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a fresh-fallback recovery drops the dead session's live-PR offset and launch observations", async () => {
  let tracked;
  const result = await startKillRecoverySession({
    sessionName: 'dead',
    sessionInfo: { startTime: new Date(0), isolationBackend: 'screen', logPath: '/old/log', url: issue, args: [issue], resolvedPullRequestUrl: pr1137, livePullRequest: { offset: 83348, shownUrl: pr1137 }, launchedAt: '2026-01-01T14:00:00.000Z', containerSeenAt: '2026-01-01T14:00:05.000Z' },
    plan: { shouldResume: true, attempt: 1, maxAttempts: 1, command: buildResumeCommand({ sessionInfo: { url: issue, args: [issue], resolvedPullRequestUrl: pr1137 }, lastSessionId: 'tool-id' }) },
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    runner: { generateSessionId: () => 'fresh', executeWithIsolation: async () => ({ success: true, executionUuid: 'fresh-uuid' }) },
    trackSession: (_id, info) => {
      tracked = info;
    },
  });
  assert.equal(result.resumed, true);
  assert.equal(tracked.livePullRequest, undefined);
  assert.equal(tracked.containerSeenAt, undefined);
  assert.ok(tracked.launchedAt > '2026-01-01T14:00:00.000Z');
  assert.equal(tracked.args[0], pr1137, 'the recovery continues the PR');
  assert.equal(tracked.resolvedPullRequestUrl, pr1137);
});

test('pre-launch lifecycle reports call the killed session "Previous session", never "Recovery session"', async () => {
  const edits = [];
  const bot = { telegram: { editMessageText: async (_c, _m, _i, text) => edits.push(text) } };
  const sessionInfo = { startTime: new Date(), chatId: 1, messageId: 2, command: 'solve', infoBlock: 'Issue: x' };
  await reportRecoveryLifecycle({ bot, sessionName: '1ddc572a', sessionInfo, phase: 'waiting', attempt: 1, delayMs: 300000 });
  assert.match(edits.at(-1), /Previous session: 1ddc572a/);
  assert.doesNotMatch(edits.at(-1), /Recovery session: 1ddc572a/);
  await reportRecoveryLifecycle({ bot, sessionName: '1ddc572a', sessionInfo, phase: 'launching', attempt: 1 });
  assert.doesNotMatch(edits.at(-1), /Recovery session/);
  assert.match(edits.at(-1), /Previous session: 1ddc572a/);
});

test('the recovery heartbeat keeps why the previous session ended', async () => {
  assert.match(formatRecoveryLifecycle({ phase: 'running', at: 'now', sessionName: '93b8d1fd', previousSession: '1ddc572a', previousCause: 'exit code 1 — killed' }), /Recovery session: 93b8d1fd\nPrevious session: 1ddc572a\nPrevious session ended: exit code 1 — killed/);
  const edits = [];
  const bot = { telegram: { editMessageText: async (_c, _m, _i, text) => edits.push(text) } };
  const sessionInfo = { startTime: new Date(), chatId: 1, messageId: 2, command: 'solve', killRecoveryResumed: true, killRecoveryOfSession: '1ddc572a', killRecoveryPreviousCause: 'exit code 1 — container OOM event', infoBlock: 'Issue: x' };
  await reportRecoveryLifecycle({ bot, sessionName: '93b8d1fd', sessionInfo });
  assert.match(edits.at(-1), /Recovery session: 93b8d1fd\nPrevious session: 1ddc572a\nPrevious session ended: exit code 1 — container OOM event/);
});
