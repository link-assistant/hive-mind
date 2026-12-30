/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beginDecision, notePublishedLog, persistDecision, readDecision } from '../src/recovery/terminal.mjs';
import { runWatchWithProgress } from '../src/lib/cli/solve/watch-progress.mjs';
import { attemptEvidence, taskAttempts } from '../src/hive-manager/task/lib/inspection.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'decision-'));
  const old = process.env.HIVE_MIND_SOLVE_LOCKS;
  process.env.HIVE_MIND_SOLVE_LOCKS = root;
  t.after(async () => {
    if (old === undefined) delete process.env.HIVE_MIND_SOLVE_LOCKS;
    else process.env.HIVE_MIND_SOLVE_LOCKS = old;
    await rm(root, { recursive: true, force: true });
  });
  const session = randomUUID();
  const target = { session, provider: 'github', owner: 'example', repo: 'repo', prNumber: 2, issueNumber: 1 };
  const task = { sessionName: session, exitCode: 0, url: 'https://github.com/example/repo/issues/1', startTime: new Date(Date.now() - 1).toISOString(), logPath: join(root, 'output') };
  const evidence = async (overrides = {}) => {
    const entry = { ...task, ...overrides };
    const attempts = taskAttempts(entry);
    return attemptEvidence(entry, attempts, attempts.get(1));
  };
  beginDecision(target);
  return { target, task, evidence, dir: join(root, 'decisions', session) };
}

const checkedHeadSha = 'a'.repeat(40);
const prUrl = 'https://github.com/example/repo/pull/2';
const result = { success: true, reason: 'mergeable', checkedHeadSha };

test('the decision survives a lost stdout tail, includes only acknowledged uploads and never infers later merge', async t => {
  const { target, task, evidence } = await fixture(t);
  await writeFile(task.logPath, '[STDOUT] PR URL: ' + prUrl + '\n[HIVE-MIND SOLVE] {"phase":"executing"}\n{"type":"item.completed","item":[STDERR] teardown\nDocker exited 0');
  const lib = { isConsoleTimestampsEnabled: () => false, setConsoleTimestamps: () => {} };
  await notePublishedLog({ ...target, targetType: 'pr', targetNumber: 2 }, { ok: false, commentId: 55 });
  await assert.rejects(
    runWatchWithProgress({
      lib,
      run: () => result,
      finish: async () => {
        const before = await evidence();
        assert.equal(before.confirmedSuccess, true);
        assert.equal(before.solveDecision.logCommentId, undefined);
        throw new Error('follower disconnected');
      },
    }),
    /follower disconnected/
  );
  await notePublishedLog({ ...target, targetType: 'pr', targetNumber: 2 }, { ok: true, commentId: 23 });
  // Simulate teardown before solve's final cleanup can flush anything.
  const after = await evidence();
  assert.equal(after.solveDecision.logCommentId, '23');
  assert.equal(after.solveDecision.reason, 'mergeable');
  assert.equal(after.solveDecision.checkedHeadSha, checkedHeadSha);
  assert.equal(after.possibleFalseSuccess, false);
  assert.equal((await evidence({ exitCode: 1 })).confirmedSuccess, undefined);
  await rm(task.logPath);
  assert.equal((await evidence()).incompleteEvidence, true);
  assert.equal((await evidence({ prUrl })).confirmedSuccess, true);
  for (const url of [prUrl + '0', prUrl.replace('example', 'another'), task.url + '0']) assert.equal((await evidence({ url })).solveDecision, undefined);
});
test('rotated logs, reused session IDs, mixed children and incomplete files do not substitute another decision', async t => {
  const { target, task, dir } = await fixture(t);
  const started = Date.now() - 2000;
  beginDecision({ ...target, started });
  await persistDecision(result, started + 300);
  beginDecision({ ...target, started: started + 500 });
  await persistDecision({ success: false, reason: 'watch_error' }, started + 600);
  const previous = { ...task, startedAt: started, finishedAt: started + 400 };
  assert.equal((await readDecision(previous)).decision, 'success');
  assert.equal((await readDecision({ ...previous, startedAt: started + 450, finishedAt: started + 650 })).decision, 'stopped');
  assert.equal(await readDecision({ ...task, startedAt: started }), undefined);
  assert.equal(await readDecision(task), undefined);
  await writeFile(join(dir, '.temporary'), '{');
  assert.equal((await readDecision(previous)).reason, 'mergeable');
  for (const name of await readdir(dir)) await writeFile(join(dir, name), '{"success":');
  assert.equal(await readDecision(previous), undefined);
});

test('a blocked writable cannot hold cleanup and a flush only confirms local handoff', async t => {
  const { task } = await fixture(t);
  const { flushDecision } = await import('../src/recovery/terminal.mjs');
  const { flushOutput } = await import('../src/lib/runtime/flush-output.mjs');
  await persistDecision(result);
  assert.equal(await flushOutput({ writable: true, write() {} }, 5), 'timeout');
  await flushDecision({
    writable: true,
    write(_, callback) {
      setImmediate(callback);
    },
  });
  assert.equal((await readDecision(task)).output, 'flushed');
  await flushDecision({ writable: false });
  assert.equal((await readDecision(task)).output, 'closed');
});

test('a failing completion handler still records the stream handoff', async t => {
  const { task } = await fixture(t);
  const lib = { isConsoleTimestampsEnabled: () => false, setConsoleTimestamps() {} };
  await assert.rejects(
    runWatchWithProgress({
      lib,
      run: () => result,
      finish: () => {
        throw new Error('follower disconnected');
      },
    }),
    /follower disconnected/
  );
  assert.equal((await readDecision(task)).output, 'flushed');
});

test('a delayed output callback belongs to the original run after a new decision starts', async t => {
  const { task, target } = await fixture(t);
  const { flushDecision } = await import('../src/recovery/terminal.mjs');
  await persistDecision(result);
  let release;
  const pending = flushDecision({
    writable: true,
    write(_, callback) {
      release = callback;
    },
  });
  const session = randomUUID();
  beginDecision({ ...target, session });
  await persistDecision(result);
  release();
  await pending;
  assert.equal((await readDecision(task)).output, 'flushed');
  assert.equal((await readDecision({ ...task, sessionName: session })).output, undefined);
});

test('a persisted prerequisite stop outweighs stale child evidence when stdout trails the terminal decision', async t => {
  const { task, evidence } = await fixture(t);
  await writeFile(task.logPath, '❌ Codex command failed with exit code 137');
  await persistDecision({ success: false, reason: 'merge_prerequisite', checkedHeadSha });
  const item = await evidence({ exitCode: 1, oomKilled: true });
  assert.equal(item.signature, 'merge-prerequisite');
  assert.equal(item.solveDecision.prUrl, prUrl);
});

test('a successful merge decision survives failed final publication without confirming delivery', async t => {
  const { task, target, evidence } = await fixture(t);
  await notePublishedLog({ ...target, targetType: 'pr', targetNumber: 2 }, { ok: true, commentId: 55 });
  await persistDecision(result);
  await persistDecision(undefined, Date.now(), { publicationIncomplete: true });
  const receipt = await readDecision(task);
  assert.equal(receipt.decision, 'success');
  assert.equal(receipt.publicationIncomplete, true);
  assert.equal(receipt.logCommentId, undefined);
  const report = await evidence({ prUrl });
  assert.ok(!report.confirmedSuccess);
  assert.equal(report.incompleteEvidence, true);
});
