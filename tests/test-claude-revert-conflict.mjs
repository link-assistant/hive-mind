#!/usr/bin/env node

/**
 * Unit tests for CLAUDE.md git revert conflict resolution
 *
 * This test ensures that the cleanupClaudeFile function correctly handles
 * merge conflicts when reverting the initial CLAUDE.md commit, preventing
 * regression of issue #625.
 *
 * References:
 * - Issue #625: https://github.com/link-assistant/hive-mind/issues/625
 * - Root cause: CLAUDE.md was modified after initial commit (e.g., by prettier)
 *   causing a merge conflict when git revert tries to revert the initial commit
 * - Issue #1572: cleanupClaudeFile now runs `git pull origin <branch>` before
 *   reverting (and fails the cleanup if the pull fails), then pushes the revert.
 *   Each test repository therefore gets a local bare `origin` remote.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Import the function we're testing
const { cleanupClaudeFile } = await import('../src/lib/github/solve/results.mjs');

const BRANCH = 'test-branch';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

let testsPassed = 0;
let testsFailed = 0;

function assert(condition, testName, details = '') {
  if (condition) {
    console.log(`✅ PASS: ${testName}`);
    testsPassed++;
  } else {
    console.log(`❌ FAIL: ${testName}`);
    if (details) {
      console.log(`   Details: ${details}`);
    }
    testsFailed++;
  }
}

// Helper to create a test repository with a local bare `origin` remote.
// Returns the working copy path; the bare remote lives next to it in the same root.
const createTestRepo = async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-revert-625-'));
  const originDir = path.join(rootDir, 'origin.git');
  const tempDir = path.join(rootDir, 'work');
  git(rootDir, 'init', '-q', '--bare', originDir);
  git(rootDir, 'init', '-q', tempDir);
  git(tempDir, 'symbolic-ref', 'HEAD', `refs/heads/${BRANCH}`);
  git(tempDir, 'config', 'user.email', 'test@example.com');
  git(tempDir, 'config', 'user.name', 'Test User');
  git(tempDir, 'config', 'commit.gpgsign', 'false');
  git(tempDir, 'remote', 'add', 'origin', originDir);
  return tempDir;
};

const commitAll = (tempDir, file, message) => {
  git(tempDir, 'add', file);
  git(tempDir, 'commit', '-q', '-m', message);
};

// Publish the branch so cleanupClaudeFile's `git pull origin <branch>` succeeds.
const publishBranch = tempDir => git(tempDir, 'push', '-q', '-u', 'origin', BRANCH);

// The revert must be committed locally and pushed to origin, leaving a clean tree.
const getRepoState = tempDir => ({
  clean: git(tempDir, 'status', '--short').trim() === '',
  pushed: git(tempDir, 'rev-parse', 'HEAD').trim() === git(path.join(tempDir, '..', 'origin.git'), 'rev-parse', BRANCH).trim(),
});

const removeTestRepo = tempDir => fs.rm(path.dirname(tempDir), { recursive: true, force: true });

const fileExistsAt = filePath =>
  fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);

console.log('🧪 Testing CLAUDE.md Git Revert Conflict Resolution\n');

// Test 1: Conflict when CLAUDE.md existed before and was appended to, then modified
async function test1ConflictWithExistingFile() {
  const tempDir = await createTestRepo();

  try {
    // Create initial state with existing CLAUDE.md
    const initialContent = `Issue to solve: undefined
Your prepared branch: issue-14-abc123
Your prepared working directory: /tmp/test-1

Proceed.
`;
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), initialContent);
    commitAll(tempDir, 'CLAUDE.md', 'Previous session commit');

    // Append new task info (simulate initial commit)
    const appendedContent =
      initialContent +
      `
---

Issue to solve: undefined
Your prepared branch: issue-19-xyz789
Your prepared working directory: /tmp/test-2

Proceed.
`;
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), appendedContent);
    commitAll(tempDir, 'CLAUDE.md', 'Initial commit with task details');

    const initialCommitHash = git(tempDir, 'rev-parse', 'HEAD').trim();

    // Simulate prettier removing trailing newline
    const modifiedContent = appendedContent.replace(/\n$/, '');
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), modifiedContent);
    commitAll(tempDir, 'CLAUDE.md', 'chore: format files with prettier');
    publishBranch(tempDir);

    // Revert the initial commit
    await cleanupClaudeFile(tempDir, BRANCH, initialCommitHash);

    // Verify the result
    const finalContent = await fs.readFile(path.join(tempDir, 'CLAUDE.md'), 'utf-8');
    const { clean, pushed } = getRepoState(tempDir);

    assert(finalContent === initialContent && clean && pushed, 'Conflict resolved: CLAUDE.md restored to pre-session state', `Content matches: ${finalContent === initialContent}, Status clean: ${clean}, Revert pushed: ${pushed}`);
  } catch (error) {
    assert(false, 'Conflict resolved: CLAUDE.md restored to pre-session state', error.message);
  } finally {
    await removeTestRepo(tempDir);
  }
}

// Test 2: Conflict when CLAUDE.md was created fresh in session
async function test2ConflictWithNewFile() {
  const tempDir = await createTestRepo();

  try {
    // Create initial commit without CLAUDE.md
    await fs.writeFile(path.join(tempDir, 'README.md'), '# Test Repo\n');
    commitAll(tempDir, 'README.md', 'Initial commit');

    // Add CLAUDE.md (simulate initial commit)
    const newContent = `Issue to solve: undefined
Your prepared branch: issue-19-xyz789
Your prepared working directory: /tmp/test-2

Proceed.
`;
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), newContent);
    commitAll(tempDir, 'CLAUDE.md', 'Initial commit with task details');

    const initialCommitHash = git(tempDir, 'rev-parse', 'HEAD').trim();

    // Modify CLAUDE.md in a work commit
    const modifiedContent = newContent.replace(/Proceed\.\n/, 'Proceed.');
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), modifiedContent);
    commitAll(tempDir, 'CLAUDE.md', 'chore: format files');
    publishBranch(tempDir);

    // Revert the initial commit
    await cleanupClaudeFile(tempDir, BRANCH, initialCommitHash);

    // Verify CLAUDE.md was deleted
    const fileExists = await fileExistsAt(path.join(tempDir, 'CLAUDE.md'));
    const { clean, pushed } = getRepoState(tempDir);

    assert(!fileExists && clean && pushed, 'Conflict resolved: CLAUDE.md correctly deleted', `File exists: ${fileExists}, Status clean: ${clean}, Revert pushed: ${pushed}`);
  } catch (error) {
    assert(false, 'Conflict resolved: CLAUDE.md correctly deleted', error.message);
  } finally {
    await removeTestRepo(tempDir);
  }
}

// Test 3: No conflict scenario (baseline)
async function test3NoConflict() {
  const tempDir = await createTestRepo();

  try {
    // Create initial commit with CLAUDE.md
    const content = `Issue to solve: undefined
Your prepared branch: issue-19-xyz789
Your prepared working directory: /tmp/test-2

Proceed.
`;
    await fs.writeFile(path.join(tempDir, 'CLAUDE.md'), content);
    commitAll(tempDir, 'CLAUDE.md', 'Initial commit with task details');

    const initialCommitHash = git(tempDir, 'rev-parse', 'HEAD').trim();

    // Make work commits that DON'T touch CLAUDE.md
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'src/index.js'), 'console.log("hello");\n');
    commitAll(tempDir, 'src/index.js', 'feat: add feature');
    publishBranch(tempDir);

    // Revert the initial commit (should work without conflict)
    await cleanupClaudeFile(tempDir, BRANCH, initialCommitHash);

    // Verify CLAUDE.md was deleted while the work commit is kept
    const fileExists = await fileExistsAt(path.join(tempDir, 'CLAUDE.md'));
    const workFileKept = await fileExistsAt(path.join(tempDir, 'src/index.js'));
    const { clean, pushed } = getRepoState(tempDir);

    assert(!fileExists && workFileKept && clean && pushed, 'No conflict: Normal revert worked correctly', `File exists: ${fileExists}, Work file kept: ${workFileKept}, Status clean: ${clean}, Revert pushed: ${pushed}`);
  } catch (error) {
    assert(false, 'No conflict: Normal revert worked correctly', error.message);
  } finally {
    await removeTestRepo(tempDir);
  }
}

// Run all tests
await test1ConflictWithExistingFile();
await test2ConflictWithNewFile();
await test3NoConflict();

// Print summary
console.log('\n' + '═'.repeat(60));
console.log('📊 Test Summary');
console.log('═'.repeat(60));
console.log(`Total tests: ${testsPassed + testsFailed}`);
console.log(`Passed: ${testsPassed}`);
console.log(`Failed: ${testsFailed}`);

if (testsFailed > 0) {
  console.log('\n❌ Some tests failed');
  process.exit(1);
} else {
  console.log('\n✅ All tests passed');
  process.exit(0);
}
