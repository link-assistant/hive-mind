// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesDryRun } from './helpers/telegram-dry-run.mjs';

test('dry-run checks require the expected validation message and a normal exit', () => {
  const valid = { status: 0, stdout: 'Dry-run mode: All validations passed successfully!', stderr: '' };
  const invalid = { status: 1, stdout: '', stderr: '❌ Invalid solve-overrides: unknown option' };
  assert.ok(matchesDryRun(valid, true));
  assert.ok(matchesDryRun(invalid, false));
  assert.ok(matchesDryRun({ ...invalid, stderr: '❌ Invalid hive-overrides: unknown option' }, false));
  assert.ok(!matchesDryRun({ ...valid, status: null, signal: 'SIGTERM' }, true));
  assert.ok(!matchesDryRun({ ...invalid, status: null, signal: 'SIGKILL' }, false));
  assert.ok(!matchesDryRun({ ...invalid, stderr: 'Error: module missing' }, false));
  assert.ok(!matchesDryRun({ ...invalid, status: 0 }, false));
});
