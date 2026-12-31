/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLinksStore } from '../src/lib/telegram/state/state-links.mjs';
import { createBotStateStore } from '../src/lib/telegram/state/state-store.mjs';

async function storage(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'bot-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, dbPath: join(dir, 'test.links') };
}
const failure = code => Object.assign(new Error('private path'), { code });
const fake = async () => ({ stdout: 'clink 3.8.0' });

test('a denied mirror or journal probe cannot be treated as missing', async t => {
  const { dbPath } = await storage(t);
  await fs.writeFile(dbPath, 'live');
  let denied = dbPath;
  const store = createLinksStore({
    dbPath,
    command: 'fake',
    run: fake,
    fsImpl: {
      promises: {
        ...fs,
        access: async file => {
          if (file === denied) throw failure('EACCES');
          return fs.access(file);
        },
      },
    },
  });
  await assert.rejects(store.read(), { code: 'EACCES' });
  await assert.rejects(store.write({}), { code: 'EACCES' });
  denied = dbPath.replace('.links', '.transitions.log');
  await assert.rejects(store.read({ replayJournal: true }), { code: 'EACCES' });
  assert.equal(await fs.readFile(dbPath, 'utf8'), 'live');
});

test('a successful CLI exit without replacement data cannot retire an existing journal', async t => {
  const { dbPath } = await storage(t);
  const journal = dbPath.replace('.links', '.transitions.log');
  await fs.writeFile(dbPath, 'live');
  await fs.writeFile(journal, 'pending');
  const store = createLinksStore({ dbPath, command: 'fake', run: fake });
  await assert.rejects(store.write({ marker: 'new' }, { repair: true }));
  assert.equal(await fs.readFile(dbPath, 'utf8'), 'live');
  assert.equal(await fs.readFile(journal, 'utf8'), 'pending');
});

test('an unreadable text primary cannot be replaced from a stale mirror', async t => {
  const { dir } = await storage(t);
  const store = createBotStateStore({
    dir,
    fsImpl: {
      promises: {
        ...fs,
        readFile: async (file, ...args) => {
          if (String(file).endsWith('.lino')) throw failure('EIO');
          return fs.readFile(file, ...args);
        },
      },
    },
    linksStore: { available: async () => true, read: async () => ({ version: '1', marker: 'old' }), write: async () => true },
  });
  await fs.writeFile(store.paths.lino, 'new');
  let mutated = false;
  await assert.rejects(
    store.update(() => {
      mutated = true;
    }),
    { code: 'EIO' }
  );
  assert.equal(mutated, false);
  assert.equal(await fs.readFile(store.paths.lino, 'utf8'), 'new');
});

test('a transient CLI failure cannot initialize an empty state over the only copy', async t => {
  const { dir, dbPath } = await storage(t);
  await fs.writeFile(dbPath, 'existing');
  let offline = true;
  const linksStore = createLinksStore({
    dbPath,
    command: 'fake',
    run: async () => {
      if (offline) throw failure('EAGAIN');
      return fake();
    },
  });
  const store = createBotStateStore({ dir, linksStore });
  await assert.rejects(
    store.update(() => {}),
    /No readable bot state copy/
  );
  await assert.rejects(fs.access(store.paths.lino), { code: 'ENOENT' });
  offline = false;
  assert.equal(await linksStore.available(), true);
});
