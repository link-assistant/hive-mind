#!/usr/bin/env node

/**
 * Validate changeset for CI - ensures exactly one valid changeset is added by the PR
 *
 * Key behavior:
 * - Only checks changeset files ADDED by the current PR (not pre-existing ones)
 * - Uses git diff to compare PR head against base branch
 * - Validates that the PR adds exactly one changeset with proper format
 */

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { retryGitHubOperationSync } from '../src/lib/github/operation-retry-sync.mjs';
import { readChangeset } from './lib/changeset-file.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' });
const fetchRef = ref => retryGitHubOperationSync(() => git('fetch', 'origin', ref), { noun: 'git', label: 'git fetch', retryTruncatedReply: true, maxAttempts: 3 });

function resolveBranch(branch) {
  const local = 'refs/remotes/origin/' + branch;
  git('check-ref-format', local);
  try {
    git('rev-parse', '--verify', '--quiet', local);
  } catch {
    fetchRef('refs/heads/' + branch + ':' + local);
  }
  return local;
}

function getAddedChangesetFiles() {
  const { GITHUB_BASE_REF: baseRef, GITHUB_DEFAULT_BRANCH: defaultBranch } = process.env;
  const head = process.env.GITHUB_HEAD_SHA || process.env.HEAD_SHA;
  const base = process.env.GITHUB_BASE_SHA || process.env.BASE_SHA;
  if (!base && !head && !baseRef) {
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') throw new Error('Missing PR comparison context');
    console.log('No PR context. Checking local changesets.');
    return readdirSync('.changeset').filter(file => file.endsWith('.md') && file !== 'README.md');
  }
  for (const sha of [base, head]) {
    if (sha && !/^[a-f0-9]{40}$/u.test(sha)) throw new Error('Invalid PR commit');
  }
  let from = base;
  // A stacked follow-up shares the changeset of the PR targeting the default branch.
  if (baseRef && defaultBranch && baseRef !== defaultBranch) {
    from = resolveBranch(defaultBranch);
    console.log(`Pull request targets '${baseRef}', not '${defaultBranch}'. Counting changes since their common base.`);
  } else if (base) {
    try {
      git('cat-file', '-e', base + '^{commit}');
    } catch {
      fetchRef(base);
    }
  } else if (baseRef) {
    from = resolveBranch(baseRef);
  } else throw new Error('Missing PR base');
  const output = git('diff', '--find-renames', '--diff-filter=A', '--name-only', '-z', from + '...' + (head || 'HEAD'), '--', '.changeset/');
  if (output && !output.endsWith('\0')) throw new Error('Incomplete changeset inventory');
  return output
    .split('\0')
    .filter(file => /^\.changeset\/[^/]+\.md$/u.test(file) && file !== '.changeset/README.md')
    .map(file => file.slice('.changeset/'.length));
}

try {
  console.log('Validating changesets added by this PR...');

  // Get changeset files added in this PR
  const addedChangesetFiles = getAddedChangesetFiles();
  const changesetCount = addedChangesetFiles.length;

  console.log(`Found ${changesetCount} changeset file(s) added by this PR`);
  if (changesetCount > 0) {
    console.log('Added changesets:');
    addedChangesetFiles.forEach(file => console.log(`  - ${JSON.stringify(file)}`));
  }

  // Ensure exactly one changeset file was added
  if (changesetCount === 0) {
    console.error("::error::No changeset found in this PR. Please add a changeset by running 'npm run changeset' and commit the result.");
    process.exit(1);
  } else if (changesetCount > 1) {
    console.error(`::error::Multiple changesets found in this PR (${changesetCount}). Each PR should add exactly ONE changeset.`);
    console.error('::error::Found changeset files added by this PR:');
    addedChangesetFiles.forEach(file => console.error(`  ${JSON.stringify(file)}`));
    console.error('\n::error::Please combine these into a single changeset or remove the extras.');
    process.exit(1);
  }

  // Validate the single changeset file
  const changesetFile = join('.changeset', addedChangesetFiles[0]);
  console.log(`Validating changeset: ${JSON.stringify(changesetFile)}`);

  const validation = readChangeset(changesetFile);
  console.log('Changeset validation passed');
  console.log(`   Type: ${validation.type}`);
} catch (error) {
  console.error('Error during changeset validation:', error.message);
  if (process.env.DEBUG) {
    console.error('Stack trace:', error.stack);
  }
  process.exit(1);
}
