/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { createBotLogger } from '../src/lib/telegram/state/logger.mjs';

for (const exit of [true, false])
  for (const sink of ['session', 'bot']) {
    test(sink + ' reports unverified audit writes ' + (exit ? 'at exit' : 'during operation') + ' independently of snapshots', async t => {
      const dir = await fs.promises.mkdtemp(join(tmpdir(), 'audit-'));
      t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
      const errors = [];
      const logger = { error: message => errors.push(message) };
      let writes = 0;
      const fail = () => {
        writes++;
        throw Object.assign(new Error('private-event'), { code: 'ENOSPC' });
      };
      const fsImpl = { ...fs, appendFileSync: fail, promises: { ...fs.promises, appendFile: async () => fail() } };
      const store = sink === 'session' ? createSessionStore({ dir, logger, fsImpl }) : createBotLogger({ dir, fsImpl, consoleImpl: logger, mirrorConsole: false });
      await store.ready;
      if (exit) store.flushSync();
      if (sink === 'session') assert.equal(await store.persist('example', { command: 'solve', startTime: new Date() }, { confirm: true }), true);
      else store.info('private-event');
      await store.flush();
      assert.equal(writes, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /unverified.*ENOSPC/i);
      assert.doesNotMatch(errors[0], /private-event/);
      assert.deepEqual(store.lastAppendFailure, { phase: exit ? 'exit' : 'append', code: 'ENOSPC', count: 1, effect: 'unknown' });
      if (sink === 'bot') assert.equal(store.fileDisabled, true);
    });
  }
