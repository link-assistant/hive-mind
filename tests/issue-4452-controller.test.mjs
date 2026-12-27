/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { fork } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../src/hive-manager/maintenance/controller.mjs';
import { launchBotWithRetry } from '../src/lib/telegram/bot-launcher.mjs';

test('handover never clears pending updates at webhook deletion', async () => {
  let received;
  await launchBotWithRetry(
    {
      telegram: {
        deleteWebhook: async data => {
          received = data;
        },
      },
      launch: async () => {},
    },
    { dropPendingUpdates: false }
  );
  assert.equal(received.drop_pending_updates, false);
});

test('single-owner activation, failed staging, crash rollback and journal recovery', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'controller-'));
  const state = { active: ['solve', 'recovery-2'], queue: ['waiting'], completed: [] };
  await writeFile(dir + '/package.json', '{"version":"1.0.0"}');
  await writeFile(dir + '/state', JSON.stringify(state));
  const setup = () =>
    createController({
      dir,
      base: dir,
      deadline: 4000,
      install: async (_, v) => {
        if (v === '5.0.0') throw new Error('download');
        return v;
      },
      check: async root => {
        if (root === '4.0.0') throw new Error('schema');
      },
      inspect: async () => ({}),
      launch: file => fork(new URL('../experiments/issue-4452-controller.mjs', import.meta.url), [dir, file.startsWith(dir) ? '1.0.0' : file.split('/')[0]], { execArgv: [] }),
    });
  let controller = setup();
  t.after(async () => {
    await controller.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  await controller.boot();
  const first = controller.status();
  assert.equal(first.healthy, true);
  const { operate } = controller;
  assert.equal((await operate('plan', '2.0.0')).desired, '2.0.0');
  for (const version of ['latest', '4.0.0', '5.0.0']) {
    await assert.rejects(operate('apply', version));
    assert.equal(controller.status().controller, first.controller);
  }
  state.completed.push(state.active.shift());
  await writeFile(dir + '/state', JSON.stringify(state));
  const apply = operate('apply', '2.0.0');
  await assert.rejects(operate('apply', '3.0.0'), /busy/);
  const second = await apply;
  assert.notEqual(second.controller, first.controller);
  assert.equal(second.supervisor, first.supervisor);
  assert.equal(second.running.version, '2.0.0');
  assert.equal((await operate('verify')).healthy, true);
  await assert.rejects(operate('apply', '3.0.0'), /activating/);
  assert.equal(controller.status().running.version, '2.0.0');
  await controller.shutdown();
  controller = setup();
  await controller.boot();
  assert.equal(controller.status().running.version, '2.0.0');
  assert.equal((await controller.operate('rollback')).running.version, '1.0.0');
  const owners = (await readFile(dir + '/owners', 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.deepEqual(
    owners.map(o => o.version),
    ['1.0.0', '2.0.0', '2.0.0', '2.0.0', '1.0.0']
  );
  for (const row of owners.slice(1)) assert.deepEqual(row, { version: row.version, ...state });
});
