#!/usr/bin/env node
import { protectBranch, verifyFixtureIssue, verifyFixturePush } from './repository-operations.mjs';
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { retryFreshClone } from '../../git/fresh-clone.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { sanitizeForPublication, writeSanitizedPublicationFile } from '../../logging/sanitize/token-sanitization.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { wrapRunnerWithTransientRetry } from '../operation-retry.mjs';
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
import { helloWorldIssue, helloWorldReadme } from '../automation/fixtures/hello-world-task.mjs';
// Use use-m to dynamically import modules for cross-runtime compatibility.
// Issue #2113: bootstrap through the shared helper so this utility inherits the
// same corrupt/incomplete-alias recovery as the rest of the codebase instead of
// crashing on a partially installed global package.
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
// Issue #2192: send the token preemptively so clones/pushes are never counted
// against GitHub's anonymous-download budget.
import { ensureAuthenticatedGitTransport } from '../repositories/git-auth-transport.mjs';
// Issue #2247 (H9): the single source of truth for which languages a task
// container can build and run.
import { listTaskImageLanguages, pickTaskImageLanguage, TASK_IMAGE_BASE } from '../../cli/tasks/image-languages.mjs';

const run = wrapRunnerWithTransientRetry(promisify(execFile));
const createOnce = wrapRunnerWithTransientRetry(promisify(execFile), { maxAttempts: 1 });
const use = await ensureUseM();

// Use command-stream for consistent $ behavior across runtimes
const $ = wrapDollarWithGhRetry((await use('command-stream')).$);

const crypto = (await import('crypto')).default;

// Generate UUIDv7
function generateUUIDv7() {
  // UUIDv7 has timestamp in the first 48 bits
  const timestamp = Date.now();
  const timestampHex = timestamp.toString(16).padStart(12, '0');

  // Random data for the rest
  const randomBytes = crypto.randomBytes(10);

  // Format as UUID with version 7 (0111) and variant bits (10)
  const uuid = [timestampHex.slice(0, 8), timestampHex.slice(8, 12), '7' + randomBytes.toString('hex').slice(0, 3), ((randomBytes[2] & 0x3f) | 0x80).toString(16).padStart(2, '0') + randomBytes.toString('hex').slice(5, 7), randomBytes.toString('hex').slice(7, 19)].join('-');

  return uuid;
}

// Issue #2247 (H9): pick only from toolchains the task image actually ships.
// The old pool held 40 languages; the image has 16 of them. A Scala task was
// created on 2026-09-13 and the container answered `/bin/sh: 1: scalac: not
// found` - no tool or model could have finished it.
const randomLanguage = pickTaskImageLanguage();

// Generate repository name with UUIDv7
const uuid = generateUUIDv7();
const repoName = `test-hello-world-${uuid}`;

console.log('🚀 Creating test repository for solve.mjs testing');
console.log(`📦 Repository: ${repoName}`);
console.log(`💻 Language: ${randomLanguage} (one of ${listTaskImageLanguages().length} shipped by ${TASK_IMAGE_BASE})`);
console.log('');

try {
  // Get current GitHub user
  const userResult = process.env.AUTOMATION_LAYER === 'app' ? null : await $({ signal: AbortSignal.timeout(180_000) })`gh api user --jq .login`;
  if (userResult && !confirmedCommand(userResult)) throw new Error(commandOutput(userResult));
  const githubUser = userResult ? userResult.stdout.toString().trim() : process.env.GITHUB_REPOSITORY_OWNER;
  if (!githubUser) throw new Error('App repository creation requires GITHUB_REPOSITORY_OWNER');
  const fullName = `${githubUser}/${repoName}`;
  console.log(`👤 User: ${githubUser}`);

  // Define repoUrl at the beginning
  const repoUrl = `https://github.com/${githubUser}/${repoName}`;

  // Create the repository with initial README to avoid empty repo
  process.stdout.write('📝 Creating repository with initial README... ');

  // Create a temporary directory for initial setup
  const tempDir = `/tmp/${repoName}-init`;
  const fs = (await import('fs')).promises;

  try {
    // A collision or ambiguous create must never overwrite an existing repository.
    await createOnce('gh', ['repo', 'create', fullName, '--public', '--description', 'Test repository for automated issue solving', '--clone=false'], { timeout: 180_000 });
    await fs.mkdir(tempDir, { mode: 0o700 });

    await ensureAuthenticatedGitTransport({ $, log: async message => console.log(message), reason: 'test repository setup' });
    const cloneResult = await retryFreshClone(tempDir, () => $({ signal: AbortSignal.timeout(180_000) })`git clone ${repoUrl} ${tempDir} 2>&1`);
    if (!confirmedCommand(cloneResult)) throw new Error('Cannot confirm fresh clone: ' + commandOutput(cloneResult));

    // Always create README to ensure non-empty repo
    const readmeContent = helloWorldReadme({ repoName, randomLanguage });

    const readmePath = `${tempDir}/README.md`;
    await fs.writeFile(readmePath, readmeContent);

    // Verify README was created
    try {
      await fs.access(readmePath);
    } catch (error) {
      throw new Error('Failed to create README file', { cause: error });
    }

    // Set up git authentication using gh
    process.stdout.write('Setting up git authentication... ');
    const authSetupResult = await $`cd ${tempDir} && gh auth setup-git 2>&1`;
    if (!confirmedCommand(authSetupResult)) {
      console.log('⚠️  gh auth setup-git had issues');
      console.log('Output:', authSetupResult.stdout.toString());
    } else {
      console.log('✅');
    }

    await run('git', ['checkout', '-B', 'main'], { cwd: tempDir });
    // Add README
    process.stdout.write('Adding README to git... ');
    const addResult = await $`cd ${tempDir} && git add README.md`;
    if (!confirmedCommand(addResult)) {
      throw new Error('Failed to add README to git');
    }
    console.log('✅');

    // Commit README
    process.stdout.write('Committing README... ');
    const commitResult = await $`cd ${tempDir} && git commit -m "Initial commit with README"`;
    if (!confirmedCommand(commitResult)) throw new Error('Failed to commit README');
    const { stdout: sha } = await run('git', ['rev-parse', 'HEAD'], { cwd: tempDir });
    const { stdout: remote } = await run('git', ['remote', 'get-url', '--push', 'origin'], { cwd: tempDir });
    if (remote.trim().replace(/\.git$/, '') !== repoUrl) throw new Error('Unexpected fixture push destination');
    await createOnce('git', ['push', '-u', 'origin', 'main'], { cwd: tempDir, timeout: 30000, killSignal: 'SIGKILL' });
    await interruptibleDelay(2000);
    await verifyFixturePush(fullName, sha.trim());
    console.log('✅ Fixture commit verified');
    await fs.rm(tempDir, { recursive: true, force: true });
    // Free accounts may lack protection. Warn separately from issue creation.
    try {
      await protectBranch(fullName, 'main');
      console.log('✅ Branch protection verified');
    } catch (protectError) {
      console.log('⚠️  Could not set branch protection:', protectError.message);
    }
  } catch (error) {
    console.log('❌ Failed!');
    console.error('Error:', error.message);
    process.exit(1);
  }

  // Create the issue
  process.stdout.write('🎯 Creating issue... ');

  const { title: issueTitle, body: issueBody } = helloWorldIssue(randomLanguage);

  let createIssueResult;
  let issueUrl;

  try {
    // Write issue body to a temp file to avoid shell escaping issues
    const fs = (await import('fs')).promises;
    const issueBodyFile = `/tmp/issue-body-${crypto.randomUUID()}.md`;
    const safeTitle = await sanitizeForPublication(issueTitle);
    await writeSanitizedPublicationFile(issueBodyFile, issueBody);

    // Pass the title literally. An ambiguous create response cannot be replayed.
    try {
      createIssueResult = await createOnce('gh', ['issue', 'create', '--repo', repoUrl, '--title', safeTitle, '--body-file', issueBodyFile], { cwd: '/tmp', timeout: 30000, killSignal: 'SIGKILL' });
    } finally {
      await fs.unlink(issueBodyFile);
    }

    // Extract issue URL from the output
    const issueOutput = createIssueResult.stdout.toString().trim();
    issueUrl = issueOutput.split('\n').pop(); // Last line contains the URL
  } catch (issueError) {
    console.log('❌ Failed!');
    console.error('Error:', issueError.message);
    process.exit(1);
  }

  verifyFixtureIssue(fullName, issueUrl);
  console.log('✅');
  console.log('');

  // Output summary
  console.log('✨ Test environment created successfully!');
  console.log('');
  console.log('📦 Repository:');
  console.log(`   ${repoUrl}`);
  console.log('');
  console.log('🎯 Issue:');
  console.log(`   ${issueUrl}`);
  console.log('');
  console.log('🚀 Test with:');
  console.log(`   ./solve.mjs "${issueUrl}"`);
} catch (error) {
  console.log('');
  console.error('❌ Error:', error.message);
  process.exit(1);
}
