#!/usr/bin/env node
/**
 * Issue #3278: the bot persists a session while it serves Telegram updates, so
 * the session snapshot is written off the event loop. `flush()` waits for it and
 * `flushSync()` (the exit handler) still writes whatever is pending.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSessionStore } from '../src/lib/sessions/store.mjs';

const startTime = new Date('2026-06-14T18:00:00.000Z');

const countingFs = () => {
  const syncCalls = [];
  const wrap =
    name =>
    (...args) => {
      syncCalls.push(name);
      return fs[name](...args);
    };
  return { syncCalls, fsImpl: { ...fs, mkdirSync: wrap('mkdirSync'), readFileSync: wrap('readFileSync'), writeFileSync: wrap('writeFileSync'), renameSync: wrap('renameSync'), appendFileSync: wrap('appendFileSync'), promises: fs.promises } };
};

const withDir = async fn => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-3278-store-'));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test('persist, remove and load make no synchronous fs call', async () => {
  await withDir(async dir => {
    const { syncCalls, fsImpl } = countingFs();
    const store = createSessionStore({ dir, fsImpl });
    store.persist('uuid-1', { startTime, isolationBackend: 'screen', sessionId: 'uuid-1', command: 'solve' });
    store.persist('uuid-2', { startTime, isolationBackend: 'screen', sessionId: 'uuid-2', command: 'solve' });
    store.remove('uuid-1', { status: 'done', exitCode: 0 });
    const loaded = await store.load();
    await store.flush();
    assert.deepEqual(syncCalls, []);
    assert.deepEqual(
      loaded.map(entry => entry.sessionName),
      ['uuid-2'],
      'load() sees every update recorded before it'
    );
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(store.snapshotPath, 'utf8')).sessions), ['uuid-2']);
  });
});

test('flushSync() writes a pending snapshot update before the process exits', async () => {
  await withDir(async dir => {
    const store = createSessionStore({ dir });
    store.persist('uuid-exit', { startTime, isolationBackend: 'screen', sessionId: 'uuid-exit', command: 'solve' });
    store.flushSync();
    assert.ok('uuid-exit' in JSON.parse(fs.readFileSync(store.snapshotPath, 'utf8')).sessions, 'the pending persist is on disk');
    store.remove('uuid-exit', { status: 'done', exitCode: 0 });
    assert.ok(!('uuid-exit' in JSON.parse(fs.readFileSync(store.snapshotPath, 'utf8')).sessions), 'after flushSync() updates are written synchronously');
    await store.flush();
  });
});

test('a second confirmed launch is persisted immediately after the first', { timeout: 3000 }, async () => {
  await withDir(async dir => {
    const store = createSessionStore({ dir });
    for (const sessionId of ['first', 'second']) {
      assert.equal(await store.persist(sessionId, { startTime, sessionId, launchPending: true }, { confirm: true }), true);
    }
    await store.flush();
    assert.deepEqual(
      (await store.load()).map(entry => entry.sessionName),
      ['first', 'second']
    );
  });
});

for (const exit of [false, true]) {
  test('preserve other sessions on a failed read, exit=' + exit, () =>
    withDir(async dir => {
      const original = JSON.stringify({ version: 1, sessions: { prior: { sessionId: 'prior' } } });
      const fail = () => {
        throw Object.assign(new Error('unavailable'), { code: 'EIO' });
      };
      const fsImpl = { ...fs, readFileSync: fail, promises: { ...fs.promises, readFile: async () => fail() } };
      const store = createSessionStore({ dir, fsImpl });
      fs.writeFileSync(store.snapshotPath, original);
      const saved = store.persist('next', { sessionId: 'next' }, { confirm: true });
      if (exit) store.flushSync();
      await store.flush();
      assert.equal(await saved, false);
      assert.equal(fs.readFileSync(store.snapshotPath, 'utf8'), original);
      const restored = createSessionStore({ dir });
      assert.equal(await restored.persist('next', { sessionId: 'next' }, { confirm: true }), true);
      await restored.flush();
      assert.deepEqual(
        (await restored.load()).map(row => row.sessionName),
        ['prior', 'next']
      );
    })
  );
}

test('recover malformed JSON only after retaining its exact bytes, refuse unknown layouts', () =>
  withDir(async dir => {
    const store = createSessionStore({ dir });
    const broken = Buffer.from([123, 255, 10]);
    fs.writeFileSync(store.snapshotPath, broken);
    assert.equal(await store.persist('next', { sessionId: 'next' }, { confirm: true }), true);
    await store.flush();
    assert.deepEqual(fs.readFileSync(store.snapshotPath + '.corrupt'), broken);
    for (const other of ['{', '{"version":2,"sessions":{}}', '{"sessions":[]}']) {
      fs.writeFileSync(store.snapshotPath, other);
      const saved = await store.persist('next', { sessionId: 'next' }, { confirm: true });
      await store.flush();
      assert.equal(saved, false);
      assert.equal(fs.readFileSync(store.snapshotPath, 'utf8'), other);
      assert.deepEqual(fs.readFileSync(store.snapshotPath + '.corrupt'), broken);
    }
  }));
