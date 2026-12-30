/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTelegramCommandRouting } from '../src/lib/telegram/messages/telegram-command-routing.mjs';

const peer = { id: 22, is_bot: true, username: 'HiveMindBot' };
const chat = { id: -7, type: 'supergroup' };
const state = JSON.stringify([[chat.id, [peer.id]]]);
async function setup(t, linksStore) {
  const stateDir = await mkdtemp(join(tmpdir(), 'peer-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const file = join(stateDir, 'telegram-peers-11.json');
  let route;
  const telegram = { callApi: async method => (method === 'getChatAdministrators' ? [] : { user: peer, status: result.status }) };
  const restart = () =>
    installTelegramCommandRouting(
      {
        telegram,
        use: handler => {
          route = handler;
        },
      },
      { stateDir, linksStore }
    );
  restart();
  const result = { file, restart, status: 'member' };
  result.run = async (message = { text: '/limits' }) => {
    const events = [];
    const ctx = { botInfo: { id: 11 }, me: 'MainBot', chat, update: { message }, message, telegram, intake: { claim: async () => true, defer: () => events.push('retry'), reject: reason => events.push(reason) } };
    await route(ctx, () => events.push('dispatch'));
    return events;
  };
  return result;
}

test('unreadable and malformed snapshots retain bare commands until verification succeeds', async t => {
  const s = await setup(t);
  await mkdir(s.file);
  assert.deepEqual(await s.run(), ['retry']);
  await rm(s.file, { recursive: true });
  for (const invalid of ['', '{', '[[1,[]]]', '[[-7,["22"]]]', '[[-7,[22]],[-7,[]]]']) {
    await writeFile(s.file, invalid);
    assert.deepEqual(await s.run(), ['retry']);
    assert.equal(await readFile(s.file, 'utf8'), invalid);
    assert.deepEqual(await s.run({ text: '/limits@MainBot' }), ['dispatch']);
  }
  await writeFile(s.file, state);
  assert.deepEqual(await s.run(), ['peer present']);
});

test('a failed peer snapshot is retried after storage recovery and survives restart', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.run(), ['dispatch']);
  await mkdir(s.file);
  await s.run({ new_chat_members: [peer] });
  await rm(s.file, { recursive: true });
  assert.deepEqual(await s.run(), ['peer present']);
  assert.equal(await readFile(s.file, 'utf8'), state);
  s.restart();
  assert.deepEqual(await s.run(), ['peer present']);
});

test('a restricted member without is_member is unknown, not a confirmed departure', async t => {
  const s = await setup(t);
  await writeFile(s.file, state);
  s.status = 'restricted';
  assert.deepEqual(await s.run(), ['retry']);
  assert.equal(await readFile(s.file, 'utf8'), state);
  s.status = 'member';
  assert.deepEqual(await s.run(), ['peer present']);
});

test('the primary commit releases polling while the optional peer mirror catches up', { timeout: 5000 }, async t => {
  const writes = [];
  let finish;
  const settled = new Promise(resolve => {
    finish = resolve;
  });
  let release;
  const hold = new Promise(resolve => {
    release = resolve;
  });
  const guard = setTimeout(() => release(), 1000);
  const s = await setup(t, {
    read: async () => null,
    write: async ({ snapshot }) => {
      writes.push(snapshot);
      if (writes.length === 1) await hold;
      else finish();
      return true;
    },
  });
  try {
    await s.run({ new_chat_members: [peer] });
    await s.run({ left_chat_member: peer });
    await s.run({ new_chat_members: [{ ...peer, id: 23 }] });
    assert.deepEqual(writes, [state]);
    assert.equal(await readFile(s.file, 'utf8'), '[[-7,[23]]]');
  } finally {
    clearTimeout(guard);
    release();
  }
  await settled;
  assert.deepEqual(writes, [state, '[[-7,[23]]]']);
});
