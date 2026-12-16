#!/usr/bin/env node

/**
 * Test script for merge-changesets.mjs changes (Issue #1452)
 *
 * Tests that:
 * 1. Multiple changesets remain as separate files (not merged into one)
 * 2. Bump types are harmonized to the highest level
 * 3. @changesets/cli will produce separate bullet items
 *
 * The real scripts/merge-changesets.mjs is executed with its cwd set to a
 * temporary directory, so its relative `.changeset` path resolves to the
 * fixture directory instead of the repository's own `.changeset`.
 */

import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'merge-changesets.mjs');
const TEST_DIR = mkdtempSync(join(tmpdir(), 'test-merge-changesets-1452-'));
const CHANGESET_DIR = join(TEST_DIR, '.changeset');

function runMergeScript() {
  return execFileSync(process.execPath, [SCRIPT_PATH], { cwd: TEST_DIR, encoding: 'utf-8' });
}

function setup() {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(CHANGESET_DIR, { recursive: true });
  writeFileSync(join(CHANGESET_DIR, 'README.md'), '# Changesets\n');
  writeFileSync(join(CHANGESET_DIR, 'config.json'), JSON.stringify({ baseBranch: 'main' }));
}

function createChangeset(name, type, description) {
  const content = `---\n'@link-assistant/hive-mind': ${type}\n---\n\n${description}\n`;
  writeFileSync(join(CHANGESET_DIR, `${name}.md`), content);
}

function getChangesetFiles() {
  return readdirSync(CHANGESET_DIR).filter(f => f.endsWith('.md') && f !== 'README.md');
}

function parseChangeset(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  const versionMatch = content.match(/'@link-assistant\/hive-mind':\s+(major|minor|patch)/);
  const parts = content.split('---');
  const description = parts.length >= 3 ? parts.slice(2).join('---').trim() : '';
  return { type: versionMatch?.[1], description };
}

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

// Test 1: Multiple changesets with same bump type stay as separate files
console.log('Test 1: Same bump type - files stay separate');
{
  setup();
  createChangeset('fix-a', 'patch', 'Fix A description');
  createChangeset('fix-b', 'patch', 'Fix B description');

  const output = runMergeScript();

  const files = getChangesetFiles();
  // The script prints "All changesets already have the same bump type" and exits without changes
  assert(output.includes('All changesets already have the same bump type'), 'Script reports no harmonization needed');
  assert(files.length === 2, `Expected 2 files, got ${files.length}`);
  assert(files.includes('fix-a.md'), 'fix-a.md still exists');
  assert(files.includes('fix-b.md'), 'fix-b.md still exists');
  assert(parseChangeset(join(CHANGESET_DIR, 'fix-a.md')).description === 'Fix A description', 'fix-a.md keeps its own description');
  assert(parseChangeset(join(CHANGESET_DIR, 'fix-b.md')).description === 'Fix B description', 'fix-b.md keeps its own description');
}

// Test 2: Verify the issue scenario - descriptions must NOT be merged into one
console.log('\nTest 2: Issue #1452 scenario - two patch changesets produce separate entries');
{
  setup();
  createChangeset('fix-limits', 'patch', 'Fix misleading "Retry after: 0s" message in /limits command');
  createChangeset('improve-formatting', 'patch', 'improve Solution Draft Log comment formatting for better readability');

  runMergeScript();

  const files = getChangesetFiles();
  assert(files.length === 2, `Expected 2 separate changeset files, got ${files.length}`);

  // Each file should have its own description
  const changeset1 = parseChangeset(join(CHANGESET_DIR, 'fix-limits.md'));
  const changeset2 = parseChangeset(join(CHANGESET_DIR, 'improve-formatting.md'));

  assert(changeset1.description.includes('Retry after'), 'First changeset has its own description');
  assert(changeset2.description.includes('Solution Draft Log'), 'Second changeset has its own description');
  assert(!changeset1.description.includes('Solution Draft Log'), 'First changeset does NOT contain second description');
  assert(!changeset2.description.includes('Retry after'), 'Second changeset does NOT contain first description');
}

// Test 3: Mixed bump types - lower ones get promoted
console.log('\nTest 3: Mixed bump types - lower types promoted to highest');
{
  setup();
  createChangeset('fix-patch', 'patch', 'A patch fix');
  createChangeset('feat-minor', 'minor', 'A minor feature');

  runMergeScript();

  const files = getChangesetFiles();
  assert(files.length === 2, `Expected 2 files after harmonization, got ${files.length}`);

  // Both should now be 'minor'
  for (const file of files) {
    const parsed = parseChangeset(join(CHANGESET_DIR, file));
    assert(parsed.type === 'minor', `${file} should be 'minor', got '${parsed.type}'`);
  }
  assert(parseChangeset(join(CHANGESET_DIR, 'fix-patch.md')).description === 'A patch fix', 'Promoted changeset keeps its description');
}

// Test 4: Single changeset - no changes
console.log('\nTest 4: Single changeset - no changes needed');
{
  setup();
  createChangeset('only-one', 'patch', 'Single change');

  const filesBefore = getChangesetFiles();
  assert(filesBefore.length === 1, 'One changeset file exists');

  // Script should exit early with "No harmonization needed"
  runMergeScript();

  const filesAfter = getChangesetFiles();
  assert(filesAfter.length === 1, 'Still one changeset file');
  assert(filesAfter[0] === 'only-one.md', 'Original file unchanged');
  assert(parseChangeset(join(CHANGESET_DIR, 'only-one.md')).type === 'patch', 'Single changeset keeps its bump type');
}

// Test 5: Three changesets with all different types
console.log('\nTest 5: Three changesets - all promoted to major');
{
  setup();
  createChangeset('fix-patch', 'patch', 'A patch fix');
  createChangeset('feat-minor', 'minor', 'A minor feature');
  createChangeset('breaking-major', 'major', 'A breaking change');

  runMergeScript();

  const files = getChangesetFiles();
  assert(files.length === 3, `Expected 3 files, got ${files.length}`);

  for (const file of files) {
    const parsed = parseChangeset(join(CHANGESET_DIR, file));
    assert(parsed.type === 'major', `${file} should be 'major', got '${parsed.type}'`);
  }
}

// Cleanup
rmSync(TEST_DIR, { recursive: true, force: true });

console.log('\n======================================');
if (failed > 0) {
  console.log(`FAILED: ${failed} test(s) failed, ${passed} passed`);
  process.exit(1);
} else {
  console.log(`All ${passed} tests PASSED! Issue #1452 fix verified.`);
}
console.log('======================================');
