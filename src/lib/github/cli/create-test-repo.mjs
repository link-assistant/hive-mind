#!/usr/bin/env node
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { retryFreshClone } from '../../git/fresh-clone.mjs';
import { commandOutput, isTransientNetworkError } from '../../runtime/errors/transient-errors.mjs';
import { execSyncWithRetry } from '../operation-retry.mjs';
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
  if (userResult && userResult.code !== 0) throw new Error(commandOutput(userResult));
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
    // Create the repository (will fail if it already exists, that's OK)
    const createResult = await $({ signal: AbortSignal.timeout(180_000) })`gh repo create ${fullName} --public --description "Test repository for automated issue solving" --clone=false 2>&1`;
    if (createResult.code === 0) {
      console.log('created new repository... ');
    } else if (commandOutput(createResult).includes('already exists')) {
      console.log('repository already exists... ');
    } else {
      throw new Error('Failed to create repository: ' + commandOutput(createResult));
    }

    // Create temp directory and clone
    const mkdirResult = await $`mkdir -p ${tempDir}`;
    if (mkdirResult.code !== 0) {
      throw new Error('Failed to create temp directory');
    }

    // Try to clone, if it fails (empty repo), initialize git
    await ensureAuthenticatedGitTransport({ $, log: async message => console.log(message), reason: 'test repository setup' });
    const cloneResult = await retryFreshClone(tempDir, () => $({ signal: AbortSignal.timeout(180_000) })`git clone ${repoUrl} ${tempDir} 2>&1`);
    if (cloneResult.code !== 0) {
      if (isTransientNetworkError(cloneResult)) throw new Error(commandOutput(cloneResult));
      // Clone failed (probably empty repo), initialize git locally
      const initResult = await $`cd ${tempDir} && git init`;
      if (initResult.code !== 0) {
        throw new Error('Failed to initialize git repository');
      }

      // Add remote
      const remoteResult = await $`cd ${tempDir} && git remote add origin ${repoUrl}`;
      if (remoteResult.code !== 0) {
        throw new Error('Failed to add git remote');
      }
    }

    // Always create README to ensure non-empty repo
    const readmeContent = helloWorldReadme({ repoName, randomLanguage });

    const readmePath = `${tempDir}/README.md`;
    await fs.writeFile(readmePath, readmeContent);

    // Verify README was created
    try {
      await fs.access(readmePath);
    } catch {
      throw new Error('Failed to create README file');
    }

    // Set up git authentication using gh
    process.stdout.write('Setting up git authentication... ');
    const authSetupResult = await $`cd ${tempDir} && gh auth setup-git 2>&1`;
    if (authSetupResult.code !== 0) {
      console.log('⚠️  gh auth setup-git had issues');
      console.log('Output:', authSetupResult.stdout.toString());
    } else {
      console.log('✅');
    }

    // Check if we need to create initial branch
    process.stdout.write('Checking branch status... ');
    const branchCheck = await $`cd ${tempDir} && git branch --show-current 2>/dev/null || echo ""`;
    const currentBranch = branchCheck.stdout.toString().trim();

    if (!currentBranch) {
      // No branch exists, create main branch
      const createBranchResult = await $`cd ${tempDir} && git checkout -b main`;
      if (createBranchResult.code !== 0) {
        throw new Error('Failed to create main branch');
      }
      console.log('created main branch ✅');
    } else {
      console.log(`on branch ${currentBranch} ✅`);
    }

    // Verify we're on a branch
    const verifyBranchResult = await $`cd ${tempDir} && git branch --show-current`;
    if (verifyBranchResult.code !== 0 || !verifyBranchResult.stdout.toString().trim()) {
      throw new Error('Failed to verify git branch');
    }

    // Add README
    process.stdout.write('Adding README to git... ');
    const addResult = await $`cd ${tempDir} && git add README.md`;
    if (addResult.code !== 0) {
      throw new Error('Failed to add README to git');
    }
    console.log('✅');

    // Commit README
    process.stdout.write('Committing README... ');
    const commitResult = await $`cd ${tempDir} && git commit -m "Initial commit with README"`;
    if (commitResult.code !== 0) {
      // Check if already committed
      const statusResult = await $`cd ${tempDir} && git status --porcelain`;
      if (statusResult.stdout.toString().trim()) {
        throw new Error('Failed to commit README');
      }
      console.log('already committed ✅');
    } else {
      console.log('✅');
    }

    // Push to remote
    process.stdout.write('Pushing to remote... ');

    // First, ensure we have the latest remote URL
    const remoteCheckResult = await $`cd ${tempDir} && git remote -v`;
    if (remoteCheckResult.code !== 0 || !remoteCheckResult.stdout.toString().includes('origin')) {
      // Re-add the remote if missing
      await $`cd ${tempDir} && git remote remove origin 2>/dev/null || true`;
      await $`cd ${tempDir} && git remote add origin https://github.com/${githubUser}/${repoName}.git`;
    }

    // Use execSync to avoid command-stream issues with git push
    // command-stream seems to interfere with git push authentication
    try {
      const pushOutput = execSyncWithRetry('git push -u origin main 2>&1', { cwd: tempDir, encoding: 'utf8' });
      console.log('Push output:', pushOutput);

      // Check if push actually did anything
      if (!pushOutput.includes('[new branch]') && !pushOutput.includes('->')) {
        console.log('⚠️  Push may not have succeeded - no branch update detected');
      } else {
        console.log('✅');
      }
    } catch (pushError) {
      console.log('❌ Push failed');
      console.log('Error:', pushError.message);
      throw new Error('Failed to push to remote: ' + pushError.message, { cause: pushError });
    }

    // Wait a moment for GitHub to process the push
    await interruptibleDelay(2000);

    // Verify the push succeeded by checking if repo is non-empty
    process.stdout.write('Verifying repository is non-empty... ');
    let verifyResult = await $({ signal: AbortSignal.timeout(180_000) })`gh repo view ${githubUser}/${repoName} --json isEmpty --jq .isEmpty`;
    if (verifyResult.code !== 0) throw new Error(commandOutput(verifyResult));
    let isEmpty = verifyResult.stdout.toString().trim();

    // Retry once if still showing as empty (GitHub might need a moment)
    if (isEmpty === 'true') {
      console.log('waiting for GitHub to update...');
      await interruptibleDelay(3000);
      verifyResult = await $({ signal: AbortSignal.timeout(180_000) })`gh repo view ${githubUser}/${repoName} --json isEmpty --jq .isEmpty`;
      if (verifyResult.code !== 0) throw new Error(commandOutput(verifyResult));
      isEmpty = verifyResult.stdout.toString().trim();
    }

    if (isEmpty === 'true') {
      console.log('❌ Still empty!');
      // Try to get more debug info
      const branchesResult = await $`cd ${tempDir} && git branch -r`;
      console.log('Remote branches:', branchesResult.stdout.toString());
      const logResult = await $`cd ${tempDir} && git log --oneline -n 5`;
      console.log('Local commits:', logResult.stdout.toString());
      throw new Error('Repository is still empty after push');
    }
    console.log('✅');

    console.log('All repository setup complete! ✅');

    // Clean up temp directory
    await $`rm -rf ${tempDir}`;

    // Now set up branch protection
    process.stdout.write('🔒 Setting up branch protection... ');

    try {
      // Get default branch
      const defaultBranchResult = await $({ signal: AbortSignal.timeout(180_000) })`gh api repos/${githubUser}/${repoName} --jq .default_branch`;
      if (defaultBranchResult.code !== 0) throw new Error(commandOutput(defaultBranchResult));
      const defaultBranch = defaultBranchResult.stdout.toString().trim() || 'main';

      // Try to enable branch protection (may fail for free accounts)
      const protectionRules = {
        required_status_checks: null,
        enforce_admins: false,
        required_pull_request_reviews: {
          dismiss_stale_reviews: false,
          require_code_owner_reviews: false,
          required_approving_review_count: 0,
        },
        restrictions: null,
        allow_force_pushes: false,
        allow_deletions: false,
      };

      // Write rules to a temp file to avoid shell escaping issues
      const rulesFile = `/tmp/protection-rules-${Date.now()}.json`;
      await fs.writeFile(rulesFile, JSON.stringify(protectionRules, null, 2));

      const protectResult = await $({ signal: AbortSignal.timeout(180_000) })`gh api \
        --method PUT \
        repos/${githubUser}/${repoName}/branches/${defaultBranch}/protection \
        --input ${rulesFile}`;

      await fs.unlink(rulesFile);

      if (protectResult.code === 0) {
        console.log('✅');
      } else {
        console.log('⚠️  Could not set branch protection:', commandOutput(protectResult));
      }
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
    const issueBodyFile = `/tmp/issue-body-${Date.now()}.md`;
    await fs.writeFile(issueBodyFile, issueBody);

    // IMPORTANT: Workaround for command-stream quoting issue
    // Problem: command-stream adds extra single quotes around interpolated strings
    // When we use: await $({ signal: AbortSignal.timeout(180_000) })`gh issue create --title "${issueTitle}"`
    // The title becomes: 'Implement Hello World in X' (with single quotes included!)
    //
    // This is a known issue with command-stream library (see command-stream-issues/issue-09-auto-quoting.mjs)
    // The library appears to "over-escape" by adding its own single quotes around the interpolated value
    // when it detects double quotes in the template literal.
    //
    // WORKAROUND: Use Node.js native child_process.execSync instead of command-stream
    // This gives us direct control over the command string without unexpected quote additions

    // Using execSync to avoid command-stream's automatic quote addition
    const command = `gh issue create --repo ${repoUrl} --title "${issueTitle}" --body-file ${issueBodyFile}`;
    // A lost reply can mean the issue already exists. Never duplicate it.
    const output = execSyncWithRetry(command, { encoding: 'utf8', cwd: '/tmp' }, { maxAttempts: 1 });
    createIssueResult = { stdout: Buffer.from(output) };

    // Note: If GitHub CLI had a --title-file option (like --body-file), we would use that instead
    // to completely avoid shell escaping issues

    // Clean up temp file
    await fs.unlink(issueBodyFile);

    // Extract issue URL from the output
    const issueOutput = createIssueResult.stdout.toString().trim();
    issueUrl = issueOutput.split('\n').pop(); // Last line contains the URL
  } catch (issueError) {
    console.log('❌ Failed!');
    console.error('Error:', issueError.message);
    process.exit(1);
  }

  if (!issueUrl || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+$/.test(issueUrl)) {
    console.log('❌ Failed to extract issue URL');
    process.exit(1);
  }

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
