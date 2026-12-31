import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sanitizeForPublication, describeCredentialSanitizationFailure } from '../src/lib/logging/sanitize/token-sanitization.mjs';
import { DEFAULT_SANITIZE_CHUNK_BYTES, sanitizeLogFileToFile } from '../src/lib/logging/sanitize-stream.mjs';

test('a real stream above the string limit preserves every byte and the independent failed exit', { timeout: 30000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=64', 'experiments/issue-4466/bounded-stream.mjs'], { maxBuffer: 65536 });
  assert.deepEqual(JSON.parse(stdout), { bytes: 537919488, code: 7, exits: 1 });
});

test('block 50 primary failure preserves only the public coordinates and removes the partial destination', async () => {
  const start = 51274721;
  const length = 1045397;
  const sizes = Array.from({ length: 49 }, (_, i) => Math.floor(((i + 1) * start) / 49) - Math.floor((i * start) / 49));
  sizes.push(length);
  let removed = false;
  let written = 0;
  const source = {
    async stat() {
      return { size: start + length };
    },
    async read(buffer, offset, limit) {
      const bytesRead = sizes.shift();
      assert.ok(bytesRead <= limit && limit <= DEFAULT_SANITIZE_CHUNK_BYTES);
      buffer.fill(32, offset, offset + bytesRead);
      buffer[offset + bytesRead - 1] = 10;
      return { bytesRead };
    },
    async close() {},
  };
  const fsImpl = {
    async open(path, flags, mode) {
      if (flags === 'r') return source;
      assert.equal(flags, 'wx');
      assert.equal(mode, 0o600);
      return {
        async writeFile(data) {
          written += data.length;
        },
        async close() {},
      };
    },
    async unlink(path) {
      assert.equal(path, 'partial');
      removed = true;
    },
  };
  const sanitize = text =>
    sanitizeForPublication(text, {
      scanner: value => {
        if (!sizes.length) throw new Error('private scanner detail');
        return value;
      },
      residualScanner: () => [],
    });
  await assert.rejects(sanitizeLogFileToFile({ sourcePath: 'synthetic', destPath: 'partial', fsImpl, sanitize }), error => {
    assert.deepEqual([error.stage, error.blockIndex, error.blockStartChar, error.blockChars], ['primary', 50, start, length]);
    assert.doesNotMatch(describeCredentialSanitizationFailure(error), /private scanner detail/);
    return true;
  });
  assert.equal(removed, true);
  assert.equal(written, start);
});
