/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcilePendingLaunch, recordStoppedLaunch } from '../src/hive-manager/task/lib/pending-launch.mjs';
import { mirrorRecords, persistObservations } from '../src/hive-manager/task/lib/store-observations.mjs';

class LockManager {
  tryAcquire() {
    return true;
  }
  acquire() {
    return true;
  }
  release() {}
}

const record = { uuid: 'run', status: 'executing', startTime: '2026-12-23T10:00:00.000Z', options: { isolated: 'docker', isolationMode: 'detached', sessionName: 'worker', launchPending: true, launchOwner: { hostname: 'test', pid: 42 } } };
const finished = '2026-12-23T10:01:00.000Z';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'launcher-'));
  const docker = join(dir, 'docker');
  const previous = process.env.START_DOCKER_BIN;
  t.after(async () => {
    if (previous === undefined) delete process.env.START_DOCKER_BIN;
    else process.env.START_DOCKER_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.START_DOCKER_BIN = docker;
  const store = {
    lockFilePath: join(dir, 'lock'),
    records: [record],
    readLinoRecords: () => globalThis.structuredClone(store.records),
    writeLinoRecords: items => {
      store.records = items;
    },
  };
  let path;
  recordStoppedLaunch(store, { ...record, endTime: finished }, (file, value) => {
    path = file;
    writeFileSync(file, value);
  });
  const probe = body => writeFile(docker, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  await probe('echo "Error: No such container: worker" >&2; exit 1');
  const reconcile = () => reconcilePendingLaunch(store, record, { LockManager, hasActiveLaunch: () => false });
  return { path, probe, store, reconcile };
}

test('legacy launch reconciliation requires conclusive absence before using a stop receipt', async t => {
  const { probe, reconcile, store } = await fixture(t);
  for (const body of ['echo "permission denied" >&2; exit 1', 'echo "Error: No such container: other" >&2; exit 1', "echo '" + 'b'.repeat(64) + " /worker run worker {bad'"]) {
    await probe(body);
    assert.equal(reconcile(), record);
    assert.deepEqual(store.records, [record]);
  }
  await probe('echo "Error response from daemon: No such container: worker" >&2; exit 1');
  assert.equal(reconcile().exitCode, -1);
  assert.equal(store.records[0].options.launchPending, false);
});

test('legacy stop receipts require a regular, bounded file and a timestamp within the reservation', async t => {
  const { path, reconcile } = await fixture(t);
  for (const value of ['2026-12-23T09:59:59.000Z', '2027-02-29T00:00:00.000Z', '2028-01-01' + ' '.repeat(80)]) {
    await writeFile(path, value);
    assert.equal(reconcile(), record);
  }
  await rm(path);
  await writeFile(path + '.other', finished);
  await symlink(path + '.other', path);
  assert.equal(reconcile(), record);
});

test('legacy observations and pending repairs cannot select one of two matching executions', async t => {
  const { store, reconcile } = await fixture(t);
  store.records = [record, record];
  assert.equal(reconcile(), record);
  const exited = { uuid: 'run', status: 'executed' };
  const removed = { ...exited, containerState: 'removed', containerRemovedObservedAt: finished };
  const pause = { persistPauseReconciliation() {} };
  for (const [rows, originals, results] of [
    [[exited, exited], [exited], [removed]],
    [[exited], [exited, exited], [removed]],
    [[exited], [exited], [removed, exited]],
  ]) {
    store.records = rows;
    persistObservations(store, originals, results, LockManager, pause);
    assert.deepEqual(store.records, rows);
  }
  persistObservations(store, [exited], [removed], LockManager, pause);
  assert.deepEqual(store.records, [removed]);
});

test('a writer racing the observation batch cannot cause a wait, write or foreign unlock', async t => {
  const { store } = await fixture(t);
  const exited = { uuid: 'run', status: 'executed' };
  const removed = { ...exited, containerState: 'removed', containerRemovedObservedAt: finished };
  store.records = [exited];
  const calls = [];
  class Contended {
    tryAcquire() {
      calls.push('try');
      return false;
    }
    acquire() {
      calls.push('wait');
      return true;
    }
    release() {
      calls.push('release');
    }
  }
  persistObservations(store, [exited], [removed], Contended, { persistPauseReconciliation() {} });
  assert.deepEqual(calls, ['try']);
  assert.deepEqual(store.records, [exited]);
});

test('optional legacy mirror never releases another lock or propagates a release failure', () => {
  let releases = 0;
  const store = { useLinks: true, linksDbPath: 'unused', readLinoRecords: () => [] };
  class Busy extends LockManager {
    acquire() {
      return false;
    }
    release() {
      releases++;
    }
  }
  mirrorRecords(store, ['run'], Busy);
  assert.equal(releases, 0);
  class Broken extends LockManager {
    release() {
      throw new Error('failed release');
    }
  }
  assert.doesNotThrow(() => mirrorRecords(store, ['run'], Broken));
});
