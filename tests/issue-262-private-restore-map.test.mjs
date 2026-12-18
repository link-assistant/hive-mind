#!/usr/bin/env node
/**
 * sensitive-data-sanitizer#262: a private restore map in tool output must not
 * kill the whole agent session.
 *
 * The engine correctly refuses to publish a restore map with ERR_PRIVATE_MAP.
 * Hive Mind used to turn that content refusal into the generic sanitizer
 * failure, which aborted the session. It now withholds the bytes and returns a
 * fixed, value-free placeholder so the agent can continue.
 *
 * Run with: node tests/issue-262-private-restore-map.test.mjs
 */

import assert from 'node:assert/strict';
import { PRIVATE_RESTORE_MAP_WITHHELD_MESSAGE, sanitizeForPublication, sanitizeOutput } from '../src/token-sanitization.lib.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
    passed++;
  } catch (error) {
    console.log(`❌ ${name}: ${error.message}`);
    failed++;
  }
}

const PRIVATE_VALUE = 'Copperfoil Studio';
const PRIVATE_MAP = JSON.stringify(
  {
    kind: 'sensitive-data-restore-map',
    version: 1,
    documents: [
      {
        digest: '0123456789abcdef',
        occurrences: [
          {
            start: 8,
            end: 25,
            token: 'ORGANIZATION_1',
            raw: PRIVATE_VALUE,
          },
        ],
      },
    ],
  },
  null,
  2
);

await test('sanitizeOutput withholds a private restore map without failing', async () => {
  const sanitized = await sanitizeOutput(PRIVATE_MAP);
  assert.equal(sanitized, PRIVATE_RESTORE_MAP_WITHHELD_MESSAGE);
  assert.ok(!sanitized.includes(PRIVATE_VALUE), 'the private value must not survive');
  assert.ok(!sanitized.includes('sensitive-data-restore-map'), 'the map marker must not survive');
});

await test('sanitizeForPublication withholds a private restore map instead of throwing', async () => {
  const sanitized = await sanitizeForPublication(PRIVATE_MAP, {
    residualScanner: async () => [],
  });
  assert.equal(sanitized, PRIVATE_RESTORE_MAP_WITHHELD_MESSAGE);
  assert.ok(!sanitized.includes(PRIVATE_VALUE), 'the private value must not survive');
});

await test('ordinary output still passes through the sanitizer', async () => {
  const sanitized = await sanitizeOutput('plain output with no private map');
  assert.equal(sanitized, 'plain output with no private map');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
