/**
 * Bounded Docker startup inspection and removal of failed resume artifacts.
 * @hive-mind-test-suite default
 */
import { snapshotDocker, originalId, resumedId, imageId } from './helpers/snapshot-docker.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as startup from '../src/lib/docker/isolation/resume.mjs';
import { reportRecoveryLifecycle } from '../src/lib/sessions/recovery-lifecycle.mjs';

function probe(states) {
  let elapsed = 0;
  const calls = [];
  return {
    calls,
    options: {
      executionUuid: 'exec',
      now: () => elapsed,
      sleep: async ms => {
        elapsed += ms;
      },
      run: async (_binary, args, options) => {
        assert.ok(options.timeout > 0 && options.timeout <= 5000);
        calls.push(args);
        const state = states.length > 1 ? states.shift() : states[0];
        return { stdout: JSON.stringify([state.id ?? resumedId, '/original-resume-1', state.uuid ?? 'exec', state]) };
      },
    },
  };
}

const terminal = (exitCode, seconds = 2) => ({ Running: false, Status: 'exited', ExitCode: exitCode, StartedAt: '2026-10-07T09:54:10Z', FinishedAt: `2026-10-07T09:54:${10 + seconds}Z` });

for (const exitCode of [126, 127]) {
  test(`startup catches exit ${exitCode} after entrypoint startup`, async () => {
    const p = probe([{ Running: true, Status: 'running', StartedAt: terminal(0).StartedAt }, terminal(exitCode)]);
    const result = await startup.checkResumedDockerStartup('original-resume-1', p.options);
    assert.equal(result.failed, true);
    assert.equal(result.exitCode, exitCode);
    assert.match(result.error, /automatic recovery could not start/i);
    assert.equal(p.calls.length, 2);
  });
}

for (const state of [terminal(0), terminal(1), terminal(137), terminal(127, 30)]) {
  test(`exit ${state.ExitCode} at ${state.FinishedAt} does not trigger a startup fallback`, async () => {
    assert.equal((await startup.checkResumedDockerStartup('original-resume-1', probe([state]).options)).failed, false);
  });
}

test('a running recovery leaves the finite observation window', async () => {
  const p = probe([{ Running: true, Status: 'running', StartedAt: terminal(0).StartedAt }]);
  assert.equal((await startup.checkResumedDockerStartup('original-resume-1', { ...p.options, waitMs: 1000, pollMs: 250 })).failed, false);
  assert.equal(p.calls.length, 5);
});

test('created state exit code zero is not mistaken for a completed recovery', async () => {
  const p = probe([{ Running: false, Status: 'created', ExitCode: 0 }, terminal(127)]);
  assert.equal((await startup.checkResumedDockerStartup('original-resume-1', p.options)).failed, true);
});

test('a partial inspect, foreign execution or reused name cannot authorize another launch', async () => {
  const name = 'original-resume-1';
  const partial = { ...terminal(127), Running: undefined };
  const running = { Running: true, Status: 'running', StartedAt: terminal(0).StartedAt };
  for (const states of [[partial], [{ ...terminal(127), uuid: 'other' }], [running, { ...terminal(127), id: originalId }], [{ ...running, StartedAt: '2026-10-07T09:54:01Z' }, terminal(127)]]) {
    assert.equal((await startup.checkResumedDockerStartup(name, probe(states).options)).failed, false);
  }
  const p = probe([terminal(127)]);
  assert.equal((await startup.checkResumedDockerStartup(name, { ...p.options, expectedId: originalId })).failed, false);
  for (const extra of [{ stderr: 'daemon disconnected' }, { signal: 'SIGTERM' }, { code: 1 }]) {
    const run = async () => ({ stdout: JSON.stringify([resumedId, '/' + name, 'exec', terminal(127)]), ...extra });
    assert.equal((await startup.checkResumedDockerStartup(name, { executionUuid: 'exec', run, waitMs: 0 })).failed, false);
  }
  const run = async () => ({ stdout: JSON.stringify(terminal(127)) });
  assert.equal((await startup.checkResumedDockerStartup(name, { executionUuid: 'exec', run, waitMs: 0 })).failed, false);
});

test('an unavailable Docker inspect does not start duplicate work', async () => {
  const result = await startup.checkResumedDockerStartup('original-resume-1', {
    run: async () => {
      throw new Error('daemon unreachable');
    },
  });
  assert.equal(result.failed, false);
});

const snapshot = { uuid: 'exec', mode: 'docker-snapshot', sessionName: 'original-resume-1', previousSessionName: 'original', snapshotImage: 'start-command-resume/original:1' };

test('cleanup removes only the returned derived container and then its image', async () => {
  const options = { originalId, executionUuid: 'exec', originalName: 'original' };
  for (const scenario of [{ changed: 'A /tmp/work/dirty' }, { replacement: { code: 0 } }, { replacement: { tag: 'other:1' } }, { source: { uuid: 'other' } }, { restarted: true }]) {
    const docker = snapshotDocker(snapshot, { ...scenario, failed: true });
    assert.equal((await startup.cleanupFailedResumeSnapshot(snapshot, { ...options, run: docker.run })).success, false);
    assert.deepEqual(docker.actions, []);
  }
  const missing = snapshotDocker(snapshot, { failed: true, unconfirmed: true });
  assert.equal((await startup.cleanupFailedResumeSnapshot(snapshot, { ...options, run: missing.run })).success, false);
  assert.deepEqual(missing.actions, [['rm', '--', resumedId]]);
  const { run, actions } = snapshotDocker(snapshot, { failed: true });
  const result = await startup.cleanupFailedResumeSnapshot(snapshot, { ...options, run });
  assert.equal(result.success, true);
  assert.deepEqual(actions, [
    ['rm', '--', resumedId],
    ['image', 'rm', '--', imageId],
  ]);
});

test('cleanup preserves the original container and unrelated images', async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return { stdout: '' };
  };
  for (const result of [
    { ...snapshot, sessionName: 'original' },
    { ...snapshot, snapshotImage: 'konard/hive-mind:latest' },
    { ...snapshot, mode: 'docker-start' },
  ]) {
    assert.equal((await startup.cleanupFailedResumeSnapshot(result, { run })).success, false);
  }
  assert.equal(calls, 0);
});

test('cleanup failures identify both retained artifacts', async () => {
  const result = await startup.cleanupFailedResumeSnapshot(snapshot, {
    run: async () => {
      throw new Error('daemon unreachable');
    },
  });
  assert.equal(result.success, false);
  assert.match(result.error, /original-resume-1/);
  assert.match(result.error, /start-command-resume\/original:1/);
});

test('same-phase fallback reasons reach both GitHub and Telegram', async () => {
  const comments = [],
    edits = [];
  const sessionInfo = { chatId: 1, messageId: 2, startTime: new Date(), command: 'solve', args: [], url: 'https://github.com/link-assistant/hive-mind/pull/2632' };
  const context = {
    sessionName: 'original',
    sessionInfo,
    pullRequestUrl: sessionInfo.url,
    phase: 'launching',
    attempt: 1,
    bot: { telegram: { editMessageText: withEditReceipt(async (_chat, _id, _inline, body) => edits.push(body)) } },
    options: {
      runCommand: async (_binary, args) => {
        const { readFile } = await import('node:fs/promises');
        const editing = args.includes('--input');
        const body = await readFile(args[args.indexOf(editing ? '--input' : '--body-file') + 1], 'utf8');
        comments.push(editing ? JSON.parse(body).body : body);
        return { code: 0, stdout: `${sessionInfo.url}#issuecomment-123`, stderr: '' };
      },
    },
  };
  await reportRecoveryLifecycle(context);
  const reason = 'automatic recovery could not start: exit 127. Starting a fresh isolated session.';
  await reportRecoveryLifecycle({ ...context, reason });
  assert.equal(comments.length, 2);
  assert.equal(edits.length, 2);
  assert.ok(comments[1].includes(reason));
  assert.ok(edits[1].includes(reason));
});

test('without a pull request, a recovery that could not start is reported on the issue', async () => {
  const calls = [];
  const issueUrl = 'https://github.com/link-assistant/hive-mind/issues/2630';
  const sessionInfo = { chatId: 1, messageId: 2, startTime: new Date(), command: 'solve', args: [], url: issueUrl, urlContext: { owner: 'link-assistant', repo: 'hive-mind', number: 2630, type: 'issue', normalized: issueUrl } };
  const options = {
    runCommand: async (binary, args) => {
      calls.push([binary, ...args]);
      return { code: 0, stdout: `${issueUrl}#issuecomment-456`, stderr: '' };
    },
  };
  const context = { sessionName: 'original', sessionInfo, attempt: 1, bot: { telegram: { editMessageText: async () => {} } }, options };
  // Routine progress stays on Telegram.
  await reportRecoveryLifecycle({ ...context, phase: 'waiting', delayMs: 0 });
  assert.equal(calls.length, 0);
  await reportRecoveryLifecycle({ ...context, phase: 'failed', reason: 'Automatic recovery could not start: container original-resume-1 exited with code 127 after 1 seconds.' });
  assert.deepEqual(calls[0].slice(0, 4), ['gh', 'issue', 'comment', issueUrl]);
  assert.equal(sessionInfo.recoveryLifecycle.commentUrl, `${issueUrl}#issuecomment-456`);
  // The issue comment is then kept current instead of adding another one.
  await reportRecoveryLifecycle({ ...context, phase: 'launching', attempt: 1 });
  assert.deepEqual(calls[1].slice(0, 3), ['gh', 'api', 'repos/link-assistant/hive-mind/issues/comments/456']);
});
