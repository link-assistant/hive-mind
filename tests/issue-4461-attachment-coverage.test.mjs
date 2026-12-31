/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachLogToGitHub } from '../src/lib/github/index.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { postLogUploadFailureComment } from '../src/lib/github/logs/log-upload-failure.mjs';
import { attachFinalLogIfMissing } from '../src/lib/logging/attach-logs-guarantee.mjs';
import { isLatestAiWorkAttached, recordAiSessionFinished, recordLogAttached } from '../src/lib/logging/attach-state.mjs';

async function target(t, post) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-'));
  const saved = Object.fromEntries(['aiSessionsFinished', 'aiSessionsAtLatestLogAttach', 'logAttachedToGitHub', 'latestLogAttachFailed', 'latestLogUsage'].map(key => [key, global[key]]));
  t.after(async () => {
    Object.assign(global, saved);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const logFile = path.join(dir, 'session.log');
  await fs.writeFile(logFile, 'a transcript line\n'.repeat(50));
  const $ = options => async () => (options?.stdin ? post(JSON.parse(options.stdin).body) : { code: 0, stdout: '[]' });
  return { targetType: 'pr', targetNumber: 1, owner: 'example', repo: 'project', logFile, $, log: async () => {}, recordResources: async () => {} };
}

test('a completed upload only covers sessions finished when it started', async t => {
  const args = await target(t, body => {
    recordAiSessionFinished();
    return { code: 0, stdout: JSON.stringify({ body, id: 9 }) };
  });
  recordAiSessionFinished();
  assert.equal(await attachLogToGitHub(args), true);
  assert.equal(isLatestAiWorkAttached(), false);
  assert.equal(global.aiSessionsAtLatestLogAttach, 1);
  recordLogAttached();
  recordLogAttached(global, 1);
  assert.equal(global.aiSessionsAtLatestLogAttach, 2);
});

test('telemetry errors leave a verified upload intact and still attempt both samples', async t => {
  let writes = 0;
  const args = await target(t, body => ({ code: 0, stdout: JSON.stringify({ body, id: ++writes }) }));
  const phases = [];
  args.recordResources = ({ phase }) => {
    phases.push(phase);
    throw new Error('telemetry unavailable');
  };
  assert.equal(await attachLogToGitHub(args), true);
  assert.equal(writes, 1);
  assert.equal(phases.length, 2);
  assert.notEqual(phases[0], phases[1]);
});

test('simultaneous uploads share a single comment and receipt', async t => {
  let calls = 0;
  const args = await target(t, body => ({ code: 0, stdout: JSON.stringify({ body, id: ++calls }) }));
  assert.deepEqual(await Promise.all([attachLogToGitHub(args), attachLogToGitHub({ ...args })]), [true, true]);
  assert.equal(calls, 1);
});

test('a stale successful comment reply cannot confirm delivery or invite replay', async t => {
  let calls = 0;
  const args = await target(t, () => ({ code: 0, stdout: JSON.stringify({ body: 'older session', id: ++calls }) }));
  assert.equal(await attachLogToGitHub(args), false);
  assert.equal(await attachLogToGitHub(args), false);
  assert.equal(calls, 1);
  assert.equal(isLatestAiWorkAttached(), false);
});

test('the final safety net covers later sessions and rejects ambiguous success', async () => {
  const globalState = { logAttachedToGitHub: true, aiSessionsFinished: 2, aiSessionsAtLatestLogAttach: 1 };
  const messages = [];
  let calls = 0;
  const params = {
    globalState,
    prNumber: 1,
    shouldAttachLogs: true,
    log: async line => messages.push(line),
    getLogFile: () => '/tmp/log',
    attachLogToGitHub: async () => {
      calls++;
      return { success: false };
    },
  };
  assert.equal(await attachFinalLogIfMissing(params), false);
  assert.equal(calls, 1);
  assert.doesNotMatch(messages.join(' '), /✅/);
  assert.equal(
    await attachFinalLogIfMissing({
      ...params,
      attachLogToGitHub: async () => {
        recordLogAttached(globalState);
        return true;
      },
    }),
    true
  );
});

test('failure reports verify the issue receipt separately on each host and never replay a lost reply', async t => {
  const writes = [];
  const args = await target(t, () => {});
  const $ =
    options =>
    async (strings, ...values) => {
      if (!values.includes('POST')) return { code: 0, stdout: '[[]]' };
      writes.push(values[0]);
      return { code: 0, stdout: JSON.stringify({ id: 41, body: writes.length === 1 ? 'stale' : JSON.parse(options.stdin).body }) };
    };
  const send = provider => withTarget({ provider }, () => postLogUploadFailureComment({ ...args, $, targetType: 'issue', logSizeBytes: 8000, failureReason: 'Upload failed' }));
  assert.deepEqual(await Promise.all([send('gitlab'), send('gitlab')]), [false, false]);
  assert.equal(await send('gitlab'), false);
  assert.equal(writes.length, 1);
  assert.equal(await send('bitbucket'), true);
  assert.deepEqual(writes, ['repos/example/project/issues/1/comments', 'repos/example/project/issues/1/comments']);
});

test('blocked publication d25f41da keeps detector coordinates and private evidence without advising a raw upload', async t => {
  const { uploadLogWithGhUploadLog } = await import('../src/lib/github/logs/log-upload.mjs');
  const { CredentialSanitizationError } = await import('../src/lib/logging/sanitize/token-sanitization.mjs');
  const { buildLogUploadFailureComment } = await import('../src/lib/github/logs/log-upload-failure.mjs');
  const { logFile } = await target(t);
  const original = await fs.readFile(logFile);
  let attempts = 0,
    uploads = 0;
  const upload = () => {
    uploads++;
  };
  const result = await uploadLogWithGhUploadLog({
    logFile,
    runUpload: upload,
    publishToBranch: upload,
    sanitize: async () => {
      attempts++;
      throw Object.assign(new CredentialSanitizationError({ stage: 'residual-scan', cause: new Error('private detail') }), { blockIndex: 3, blockStartChar: 754697 });
    },
  });
  assert.equal(attempts, 1);
  assert.equal(uploads, 0);
  assert.equal(result.success, false);
  assert.deepEqual(await fs.readFile(logFile), original);
  const body = buildLogUploadFailureComment({ ...result, logFile, logSizeBytes: original.length, location: { kind: 'isolated-container', sessionId: 'd25f41da' } });
  assert.match(body, /residual-scan.*log block 3 starting at character 754697/);
  assert.doesNotMatch(body, /private detail|docker cp|gh-upload-log|session\.log/);
  assert.match(body, /hive-manager archive-session/);
});

test('a transient local sanitize failure starts over before any branch publication', async t => {
  const { uploadLogWithGhUploadLog } = await import('../src/lib/github/logs/log-upload.mjs');
  const { logFile } = await target(t);
  let passes = 0,
    uploads = 0;
  const result = await uploadLogWithGhUploadLog({
    logFile,
    installationToken: true,
    sleep: async () => {},
    sanitize: async ({ destPath }) => {
      passes++;
      await fs.writeFile(destPath, passes === 1 ? 'partial' : 'safe', { flag: 'wx' });
      if (passes === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    publishToBranch: async file => {
      uploads++;
      assert.equal(await fs.readFile(file, 'utf8'), 'safe');
      return { success: true, url: 'https://github.com/example/project/blob/main/log' };
    },
  });
  assert.equal(passes, 2);
  assert.equal(uploads, 1);
  assert.equal(result.success, true);
});

test('a truncated source cannot produce a publishable prefix', async t => {
  const { sanitizeLogFileToFile } = await import('../src/lib/logging/sanitize-stream.mjs');
  const { logFile } = await target(t);
  const destPath = logFile + '.sanitized';
  await assert.rejects(sanitizeLogFileToFile({ sourcePath: logFile, destPath, chunkBytes: 32, sanitize: text => text, onProgress: async () => fs.truncate(logFile, 32) }), /truncated/);
  await assert.rejects(fs.stat(destPath), { code: 'ENOENT' });
});

test('an earlier attachment does not turn a failed final upload into a zero exit', async () => {
  const { finalizeSolveProcess } = await import('../src/lib/cli/solve/finalize.mjs');
  const noop = async () => {};
  const latest = await attachFinalLogIfMissing({ shouldAttachLogs: true, prNumber: 239, log: noop, globalState: { logAttachedToGitHub: true, latestLogAttachFailed: true } });
  const exits = [];
  await finalizeSolveProcess({ publicationIncomplete: !latest, argv: {}, log: noop, getLogFile: () => null, closeSentry: noop, logActiveHandles: noop, formalAiIdleDuties: noop, safeExit: (code, reason) => exits.push({ code, reason }) });
  assert.equal(exits[0].code, 1);
  assert.match(exits[0].reason, /log publication/i);
});

test('development log failures stay incomplete across other sessions and clear after a verified retry of that session', async () => {
  const { createDevelopmentLogFinalizer } = await import('../src/lib/github/logs/development-log.finalize.mjs');
  let outcome = { skipped: 'error', diagnosis: { message: 'npm >=12.2.3 unavailable' } };
  const finalize = createDevelopmentLogFinalizer({ getParams: () => ({ enabled: true, branchName: 'work' }), register: false, collect: async () => outcome });
  await finalize({ sessionId: '71c1c19d' });
  assert.equal(finalize.hasIncompletePublication(), true);
  outcome = { committed: true, pushed: true };
  await finalize({ sessionId: 'second' });
  assert.equal(finalize.hasIncompletePublication(), true);
  await finalize({ sessionId: '71c1c19d', force: true });
  assert.equal(finalize.hasIncompletePublication(), false);
  outcome = { skipped: 'ignored' };
  await finalize({ sessionId: 'ignored' });
  assert.equal(finalize.hasIncompletePublication(), false);
  outcome = { committed: true, pushed: false };
  await finalize({ sessionId: 'third' });
  assert.equal(finalize.hasIncompletePublication(), true);
});
