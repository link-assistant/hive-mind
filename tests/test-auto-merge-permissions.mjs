#!/usr/bin/env node
/**
 * Auto-merge permissions and fork-mode guard tests
 *
 * Tests for the checkMergePermissions function and fork-mode detection
 * in the auto-merge pipeline (Issue #1226).
 *
 * Run with: node tests/test-auto-merge-permissions.mjs
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1226
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { checkMergePermissions } from '../src/lib/github/merge/merge.mjs';

// Test utilities
let testsPassed = 0;
let testsFailed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

// ============================================================================
// checkMergePermissions function tests
// ============================================================================

console.log('\n📋 checkMergePermissions Function Tests\n');

test('checkMergePermissions is exported and is a function', () => {
  assert.equal(typeof checkMergePermissions, 'function', 'checkMergePermissions should be a function');
});

// Issue #4221: these checks used to call the live GitHub API (torvalds/linux,
// link-assistant/hive-mind), so they depended on the runner's token. A fake
// `gh` on PATH now answers `gh api repos/<owner>/<repo> --jq '.permissions'`
// from FAKE_GH_PERMISSIONS, or fails like a 404 when it is unset.
const fakeGhDir = mkdtempSync(join(tmpdir(), 'fake-gh-merge-'));
const fakeGhLog = join(fakeGhDir, 'calls.log');
writeFileSync(
  join(fakeGhDir, 'gh'),
  `#!/bin/sh
printf '%s\\n' "$*" >> "${fakeGhLog}"
if [ -z "$FAKE_GH_PERMISSIONS" ]; then
  echo 'gh: Not Found (HTTP 404)' >&2
  exit 1
fi
printf '%s\\n' "$FAKE_GH_PERMISSIONS"
`
);
chmodSync(join(fakeGhDir, 'gh'), 0o755);
const originalPath = process.env.PATH;
process.env.PATH = `${fakeGhDir}${delimiter}${originalPath}`;

async function withPermissions(permissions, fn) {
  if (permissions === null) delete process.env.FAKE_GH_PERMISSIONS;
  else process.env.FAKE_GH_PERMISSIONS = JSON.stringify(permissions);
  try {
    return await fn();
  } finally {
    delete process.env.FAKE_GH_PERMISSIONS;
  }
}

await asyncTest('checkMergePermissions returns correct structure', async () => {
  const result = await withPermissions(null, () => checkMergePermissions('nonexistent-owner-12345', 'nonexistent-repo-12345', false));
  assert.ok(result !== null && result !== undefined, 'Result should not be null/undefined');
  assert.ok('canMerge' in result, 'Result should have canMerge property');
  assert.ok('permission' in result, 'Result should have permission property');
});

await asyncTest('checkMergePermissions queries the repository permissions', async () => {
  await withPermissions({ admin: false, maintain: false, push: true }, () => checkMergePermissions('some-owner', 'some-repo', false));
  const calls = readFileSync(fakeGhLog, 'utf8').trim().split('\n');
  assert.equal(calls.at(-1), 'api repos/some-owner/some-repo --jq .permissions');
});

await asyncTest('checkMergePermissions returns false for nonexistent repo', async () => {
  const result = await withPermissions(null, () => checkMergePermissions('nonexistent-owner-12345', 'nonexistent-repo-12345', false));
  assert.equal(result.canMerge, false, 'Should return canMerge=false for nonexistent repo');
  assert.equal(result.permission, null, 'Should return permission=null for nonexistent repo');
});

for (const [permission, permissions] of [
  ['admin', { admin: true, maintain: true, push: true, triage: true, pull: true }],
  ['maintain', { admin: false, maintain: true, push: true, triage: true, pull: true }],
  ['push', { admin: false, maintain: false, push: true, triage: true, pull: true }],
]) {
  await asyncTest(`checkMergePermissions allows merging with ${permission} access`, async () => {
    const result = await withPermissions(permissions, () => checkMergePermissions('some-owner', 'some-repo', false));
    assert.deepEqual(result, { canMerge: true, permission });
  });
}

await asyncTest('checkMergePermissions returns false for repos without write access', async () => {
  const result = await withPermissions({ admin: false, maintain: false, push: false, triage: false, pull: true }, () => checkMergePermissions('some-owner', 'some-repo', false));
  assert.equal(result.canMerge, false, 'Should return canMerge=false for read-only repo');
  assert.equal(result.permission, 'read', 'Should return permission=read for read-only repo');
});

process.env.PATH = originalPath;
rmSync(fakeGhDir, { recursive: true, force: true });

// ============================================================================
// Fork mode guard logic tests (unit tests with mocks)
// ============================================================================

console.log('\n📋 Fork Mode Guard Logic Tests\n');

test('Fork mode guard should block auto-merge when argv.fork is true', () => {
  // Simulate the condition from startAutoRestartUntilMergeable
  const argv = { fork: true, autoMerge: true };
  const isAutoMerge = argv.autoMerge || false;

  const shouldBlockForFork = argv.fork && isAutoMerge;
  assert.equal(shouldBlockForFork, true, 'Should block auto-merge in fork mode');
});

test('Fork mode guard should not block when argv.fork is false', () => {
  const argv = { fork: false, autoMerge: true };
  const isAutoMerge = argv.autoMerge || false;

  const shouldBlockForFork = argv.fork && isAutoMerge;
  assert.equal(shouldBlockForFork, false, 'Should not block auto-merge when not in fork mode');
});

test('Fork mode guard should not block auto-restart-until-mergeable (only auto-merge)', () => {
  const argv = { fork: true, autoMerge: false, autoRestartUntilMergeable: true };
  const isAutoMerge = argv.autoMerge || false;

  const shouldBlockForFork = argv.fork && isAutoMerge;
  assert.equal(shouldBlockForFork, false, 'Should not block auto-restart-until-mergeable even in fork mode');
});

test('Fork mode guard should handle undefined argv.fork', () => {
  const argv = { autoMerge: true };
  const isAutoMerge = argv.autoMerge || false;

  const shouldBlockForFork = argv.fork && isAutoMerge;
  assert.equal(shouldBlockForFork, undefined, 'Should be falsy when argv.fork is undefined');
  assert.ok(!shouldBlockForFork, 'Should not block when argv.fork is undefined');
});

// ============================================================================
// Permission pre-check logic tests
// ============================================================================

console.log('\n📋 Permission Pre-check Logic Tests\n');

test('Permission check should correctly identify read-only access as non-mergeable', () => {
  const permissions = { admin: false, maintain: false, push: false, pull: true, triage: false };
  const canMerge = permissions.admin === true || permissions.maintain === true || permissions.push === true;
  assert.equal(canMerge, false, 'Read-only permissions should not allow merge');
});

test('Permission check should correctly identify push access as mergeable', () => {
  const permissions = { admin: false, maintain: false, push: true, pull: true, triage: false };
  const canMerge = permissions.admin === true || permissions.maintain === true || permissions.push === true;
  assert.equal(canMerge, true, 'Push permissions should allow merge');
});

test('Permission check should correctly identify admin access as mergeable', () => {
  const permissions = { admin: true, maintain: false, push: true, pull: true, triage: false };
  const canMerge = permissions.admin === true || permissions.maintain === true || permissions.push === true;
  assert.equal(canMerge, true, 'Admin permissions should allow merge');
});

test('Permission check should correctly identify maintain access as mergeable', () => {
  const permissions = { admin: false, maintain: true, push: true, pull: true, triage: false };
  const canMerge = permissions.admin === true || permissions.maintain === true || permissions.push === true;
  assert.equal(canMerge, true, 'Maintain permissions should allow merge');
});

test('Permission check should correctly identify triage-only access as non-mergeable', () => {
  const permissions = { admin: false, maintain: false, push: false, pull: true, triage: true };
  const canMerge = permissions.admin === true || permissions.maintain === true || permissions.push === true;
  assert.equal(canMerge, false, 'Triage-only permissions should not allow merge');
});

// ============================================================================
// Summary
// ============================================================================

console.log(`\n📊 Results: ${testsPassed} passed, ${testsFailed} failed, ${testsPassed + testsFailed} total\n`);
process.exit(testsFailed > 0 ? 1 : 0);
