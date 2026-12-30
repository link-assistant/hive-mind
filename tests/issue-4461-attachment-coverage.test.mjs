/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachLogToGitHub } from '../src/lib/github/index.mjs';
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
