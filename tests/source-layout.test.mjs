// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSourceLayout } from '../scripts/check-source-layout.mjs';

test('folder limits count immediate files of every kind including in nested directories', t => {
  const root = mkdtempSync(join(tmpdir(), 'hive-layout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = join(root, 'feature');
  mkdirSync(child);
  const warnings = [];
  const errors = [];
  const report = { warn: message => warnings.push(message), error: message => errors.push(message) };
  for (let i = 0; i < 15; i++) {
    writeFileSync(join(root, String(i)), '');
    writeFileSync(join(child, String(i)), '');
  }
  assert.equal(checkSourceLayout(root, report), true);
  assert.deepEqual(warnings, []);
  writeFileSync(join(child, 'asset.json'), '');
  assert.equal(checkSourceLayout(root, report), true);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(child));
  for (let i = 16; i < 50; i++) writeFileSync(join(child, String(i)), '');
  assert.equal(checkSourceLayout(root, report), true);
  assert.deepEqual(errors, []);
  writeFileSync(join(child, 'index.mjs'), '');
  assert.equal(checkSourceLayout(root, report), false);
  assert.match(errors[0], /51 files/);
  writeFileSync(join(root, 'bad.lib.js'), '');
  assert.equal(checkSourceLayout(root, report), false);
  assert.ok(errors.some(message => message.includes('bad.lib.js')));
});
