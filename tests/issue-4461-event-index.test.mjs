/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rename, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexSessionEvents, reconnectCoverage } from '../src/recovery/event-index.mjs';
import { readAttemptEvidence, summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

const reconnect = '[STDOUT] {"type":"error","message":"Reconnecting... 1/5"}\n';
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'reconnect-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const task = { uuid: randomUUID(), logPath: join(home, 'log') };
  const update = overrides => indexSessionEvents({ ...task, ...overrides }, { home });
  const inspect = async (maxBytes = 150, attempt = { number: 1 }) => {
    const excerpt = await readAttemptEvidence(task.logPath, attempt.logOffset || 0, Infinity, maxBytes);
    const result = summarizeTaskEvidence(excerpt, attempt);
    return { ...result, ...(await reconnectCoverage(task, attempt, excerpt, result.reconnects, { home })) };
  };
  return { file: task.logPath, update, inspect, index: join(home, '.hive-mind', 'state', 'event-index') };
}

test('report bounds and reconcile indexed and overlapping events exactly once across polls, restarts and rotation', async t => {
  const { file, update, inspect, index } = await fixture(t);
  const prefix = reconnect + 'private '.repeat(80) + '\n';
  await writeFile(file, prefix + 'echo Reconnecting... waiting for network\n');
  let result = await inspect();
  assert.equal(result.reconnects, 0);
  assert.deepEqual(result.reconnectScan, { from: prefix.length, to: prefix.length + 41, complete: false });
  await update();
  await update();
  await appendFile(file, reconnect.repeat(6));
  result = await inspect();
  assert.equal(result.reconnectScan.complete, false);
  await update();
  await update();
  result = await inspect();
  assert.equal(result.reconnects, 7);
  assert.equal(result.reconnectScan.complete, true);
  const persisted = await readFile(join(index, (await readdir(index))[0]), 'utf8');
  assert.doesNotMatch(persisted, /private|Reconnecting/);
  await rename(file, file + '.old');
  await writeFile(file, reconnect);
  assert.equal((await inspect()).reconnectScan.unverifiedIndex, 7);
  await update();
  result = await inspect();
  assert.equal(result.reconnects, 1);
  assert.equal(result.reconnectScan.beforeRotation, 7);
  assert.equal(result.reconnectScan.complete, false);
  assert.equal(result.reconnectScan.rotations, 1);
});

test('skip torn lines, detect same-inode rewrite and keep a resumed attempt independent', async t => {
  const { file, update, inspect } = await fixture(t);
  await writeFile(file, reconnect + reconnect.slice(0, -1));
  await update();
  assert.equal((await inspect()).reconnects, 1);
  await appendFile(file, '\n');
  await update();
  assert.equal((await inspect()).reconnects, 2);
  await writeFile(file, 'x'.repeat(180) + '\n');
  await update();
  assert.equal((await inspect()).reconnectScan.beforeRotation, 2);
  await appendFile(file, reconnect);
  await update({ attemptNumber: 2, attemptLogOffset: 181 });
  const resumed = await inspect(40, { number: 2, logOffset: 181 });
  assert.equal(resumed.reconnects, 1);
  assert.equal(resumed.reconnectScan.rotations, 0);
  assert.equal(resumed.reconnectScan.complete, true);
});

test('five broken completion records never consume a new event or invent an operation', () => {
  const partial = '{"type":"item.completed","item":\n';
  const result = summarizeTaskEvidence({ available: true, text: partial.repeat(2) + reconnect + partial.repeat(2) + '[STDERR] noise\n' + partial }, { exitCode: 0 });
  assert.equal(result.toolEvidence.incompleteEvents, 5);
  assert.equal(result.reconnects, 1);
  assert.equal(result.failedCommands, undefined);
});
