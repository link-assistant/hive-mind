/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile, rm, open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeLogFileToFileBounded, sanitizeLogFileInWorker } from '../src/lib/logging/sanitize-worker.mjs';
import { sanitizeLogFileToFile } from '../src/lib/logging/sanitize-stream.mjs';
import { sanitizeObjectStrings } from '../src/lib/logging/sanitize/unicode-sanitization.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sanitize-receipt-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const sourcePath = join(dir, 'source');
  await writeFile(sourcePath, 'hello');
  return { sourcePath, destPath: join(dir, 'result') };
}

test('worker startup failure cannot unlink a competing destination', async t => {
  const paths = await fixture(t);
  await writeFile(paths.destPath, 'retained');
  await assert.rejects(
    sanitizeLogFileToFileBounded({
      ...paths,
      thresholdBytes: 1,
      env: {},
      workerFactory: () => {
        throw new Error('not supported');
      },
    }),
    { code: 'EEXIST' }
  );
  assert.equal(await readFile(paths.destPath, 'utf8'), 'retained');
});
test('a failed destination close cannot acknowledge a completed artifact', async t => {
  const paths = await fixture(t);
  const fsImpl = {
    unlink,
    async open(...args) {
      const file = await open(...args);
      if (args[1] === 'wx') {
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          throw new Error('sync failed');
        };
      }
      return file;
    },
  };
  await assert.rejects(sanitizeLogFileToFile({ ...paths, fsImpl }), /sync failed/);
  await assert.rejects(readFile(paths.destPath), { code: 'ENOENT' });
});
test('missing ready or incomplete worker statistics cannot certify a sanitized log', async () => {
  const full = { sourceSize: 5, bytesRead: 5, blocks: 1, forcedReleases: 0, charsWritten: 5 };
  for (const [ready, stats] of [
    [false, full],
    [true, {}],
    [true, { ...full, bytesRead: 4 }],
  ]) {
    const workerFactory = () => {
      const worker = new EventEmitter();
      worker.terminate = async () => {};
      globalThis.queueMicrotask(() => {
        if (ready) worker.emit('message', { type: 'ready' });
        worker.emit('message', { type: 'done', stats });
      });
      return worker;
    };
    await assert.rejects(sanitizeLogFileInWorker({ workerFactory }), { sanitizeWorkerStarted: true });
  }
});
test('JSON prototype keys survive Unicode repair as data and cannot supply inherited success', () => {
  const obj = sanitizeObjectStrings(JSON.parse('{"__proto__":{"success":true},"nested":["\\udc00"]}'));
  assert.equal(obj.success, undefined);
  assert.ok(Object.hasOwn(obj, '__proto__'));
  assert.equal(obj.nested[0], '\ufffd');
});

test('the worker confirms only the requested source interval', async t => {
  const paths = await fixture(t);
  const stats = await sanitizeLogFileInWorker({ ...paths, startByte: 1, endByte: 4 });
  assert.equal(stats.bytesRead, 3);
  assert.equal(await readFile(paths.destPath, 'utf8'), 'ell');
});
test('async progress failure aborts publication without leaving a partial artifact', async t => {
  const paths = await fixture(t);
  await assert.rejects(
    sanitizeLogFileToFile({
      ...paths,
      onProgress: async () => {
        throw new Error('progress rejected');
      },
    }),
    /progress rejected/
  );
  await assert.rejects(readFile(paths.destPath), { code: 'ENOENT' });
});
