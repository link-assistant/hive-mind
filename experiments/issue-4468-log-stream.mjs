/* global console, process */
// Run with node --expose-gc --max-old-space-size=192 --stack-size=512 experiments/issue-4468-log-stream.mjs.
// The sparse transcript has real record boundaries and a fixed logical size.
// Hash each sanitized output block to keep disk use small.
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { sanitizeLogFileToFile } from '../src/lib/logging/sanitize-stream.mjs';
import { readLogTextBounded } from '../src/lib/logging/bounded-read.mjs';
import { sanitizeForPublication } from '../src/lib/logging/sanitize/token-sanitization.mjs';

const dir = await mkdtemp(join(tmpdir(), 'log-stream-'));
const sourcePath = join(dir, 'input');
const destPath = join(dir, 'manifest');
const step = 1024 * 1024;
const blocks = 513;
try {
  const file = await open(sourcePath, 'wx', 0o600);
  try {
    for (let i = 1; i <= blocks; i++) {
      const line = '\nrecord ' + i + '\n';
      await file.write(line, i * step - line.length);
    }
  } finally {
    await file.close();
  }
  const input = await stat(sourcePath);
  assert.equal(input.size, blocks * step);
  const excerpt = await readLogTextBounded(sourcePath, { maxBytes: 3 * step });
  assert.ok(excerpt.includes('record 1\n') && excerpt.includes('record 513\n') && !excerpt.includes('record 200\n'));
  const transform = text => createHash('sha256').update(text).digest('hex') + '\n';
  let count = 0;
  const sanitize = text => {
    if (++count === 50) throw new Error('Injected publication failure');
    return sanitizeForPublication(text);
  };
  await assert.rejects(sanitizeLogFileToFile({ sourcePath, destPath, transform, sanitize, endByte: 52 * step }), { blockIndex: 50, blockStartChar: 49 * step });
  await assert.rejects(stat(destPath), { code: 'ENOENT' });
  assert.equal((await stat(sourcePath)).size, input.size);
  const onProgress = ({ blocks }) => {
    if (blocks % 32) return;
    globalThis.gc?.();
    const { heapUsed, rss } = process.memoryUsage();
    console.log({ blocks, heapUsed, rss });
    assert.ok(heapUsed < 160 * step && rss < 384 * step);
  };
  const result = await sanitizeLogFileToFile({ sourcePath, destPath, transform, onProgress });
  assert.equal(result.bytesRead, input.size);
  assert.equal(result.blocks, blocks);
  assert.equal(result.charsWritten, blocks * 65);
  console.log(JSON.stringify({ ...result, inputAllocated: input.blocks * 512, peakKiB: process.resourceUsage().maxRSS }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
