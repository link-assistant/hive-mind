#!/usr/bin/env node
import { evidencePending, retentionWarning } from '../logs/retention.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { forkDestination, forkRepositoryName } from '../repositories/repository-names.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

// Main execution logic module for solve command
// Extracted from solve.mjs to keep files under 1500 lines

// Use use-m to dynamically import modules for cross-runtime compatibility
// Check if use is already defined globally (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const { QUIET_PROBE } = await import('../../runtime/quiet-probe.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const $ = wrapDollarWithGhRetry(__rawDollar$);
const os = (await use('os')).default;
const path = (await use('path')).default;
const fs = (await use('fs')).promises;
// crypto module not used, removed to fix linting

// Import memory check functions (RAM, swap, disk)
const memoryCheck = await import('../../../memory-check.mjs');

// Import shared library functions
const lib = await import('../../../lib.mjs');
const { log, getLogFile, cleanErrorMessage, formatAligned } = lib;

// Import GitHub-related functions
import * as githubLib from '../index.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log
// Import Sentry integration
const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

const { sanitizeLogContent, attachLogToGitHub } = githubLib;

// Create or find temporary directory for cloning the repository
export const setupTempDirectory = async argv => {
  let tempDir;
  let isResuming = argv.resume;

  if (isResuming) {
    // When resuming, try to find existing directory or create a new one
    const scriptDir = path.dirname(process.argv[1]);
    const sessionLogPattern = path.join(scriptDir, `${argv.resume}.log`);

    try {
      // Check if session log exists to verify session is valid
      await fs.access(sessionLogPattern);
      await log(`🔄 Resuming session ${argv.resume} (session log found)`);

      // For resumed sessions, create new temp directory since old one may be cleaned up
      tempDir = path.join(os.tmpdir(), `gh-issue-solver-resume-${argv.resume}-${Date.now()}`);
      await fs.mkdir(tempDir, { recursive: true });
      await log(`Creating new temporary directory for resumed session: ${tempDir}`);
    } catch (err) {
      reportError(err, {
        context: 'resume_session_setup',
        sessionId: argv.resume,
        operation: 'find_session_log',
      });
      await log(`Warning: Session log for ${argv.resume} not found, but continuing with resume attempt`);
      tempDir = path.join(os.tmpdir(), `gh-issue-solver-resume-${argv.resume}-${Date.now()}`);
      await fs.mkdir(tempDir, { recursive: true });
      await log(`Creating temporary directory for resumed session: ${tempDir}`);
    }
  } else {
    tempDir = path.join(os.tmpdir(), `gh-issue-solver-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    await log(`\nCreating temporary directory: ${tempDir}`);
  }

  return { tempDir, isResuming };
};

// Handle fork creation and repository setup
export const setupRepository = async (argv, owner, repo) => {
  let repoToClone = `${owner}/${repo}`;
  let forkedRepo = null;
  let upstreamRemote = null;

  if (argv.fork) {
    await log(`\n${formatAligned('🍴', 'Fork mode:', 'ENABLED')}`);
    await log(`${formatAligned('', 'Checking fork status...', '')}\n`);

    // Get current user
    const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
    if (userResult.code !== 0) {
      await log(`${formatAligned('❌', 'Error:', 'Failed to get current user')}`);
      process.exit(1);
    }
    const currentUser = forkDestination(userResult.stdout.toString().trim());

    // Determine fork name based on --prefix-fork-name-with-owner-name option
    const forkRepoName = forkRepositoryName(owner, repo, argv?.prefixForkNameWithOwnerName);
    const forkFullName = `${currentUser}/${forkRepoName}`;

    // Check if fork already exists
    const forkCheckResult = await quietProbe($)`gh repo view ${forkFullName} --json name 2>/dev/null`;

    if (forkCheckResult.code === 0) {
      // Fork exists
      await log(`${formatAligned('✅', 'Fork exists:', forkFullName)}`);
      repoToClone = forkFullName;
      forkedRepo = forkFullName;
      upstreamRemote = `${owner}/${repo}`;
    } else {
      // Need to create fork
      await log(`${formatAligned('🔄', 'Creating fork...', '')}`);
      let forkResult;
      if (argv.prefixForkNameWithOwnerName) {
        // Use --fork-name flag to create fork with owner prefix
        forkResult = await $`gh repo fork ${owner}/${repo} --fork-name ${forkRepoName} --clone=false`;
      } else {
        // Standard fork creation (no custom name)
        forkResult = await $`gh repo fork ${owner}/${repo} --clone=false`;
      }

      // Check if fork creation failed or if fork already exists
      if (forkResult.code !== 0) {
        await log(`${formatAligned('❌', 'Error:', 'Failed to create fork')}`);
        await log(forkResult.stderr?.toString() ? forkResult.stderr.toString() : 'Unknown error');
        process.exit(1);
      }

      // Check if the output indicates the fork already exists (from parallel worker)
      const forkOutput = forkResult.stderr?.toString() ? forkResult.stderr.toString() : '';
      if (forkOutput.includes('already exists')) {
        // Fork was created by another worker - treat as if fork already existed
        await log(`${formatAligned('ℹ️', 'Fork exists:', 'Already created by another worker')}`);
        await log(`${formatAligned('✅', 'Using existing fork:', forkFullName)}`);

        // Retry verification with exponential backoff
        // GitHub may need time to propagate the fork visibility across their infrastructure
        const maxRetries = 5;
        const baseDelay = 2000; // Start with 2 seconds
        let forkVerified = false;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          const delay = baseDelay * Math.pow(2, attempt - 1); // 2s, 4s, 8s, 16s, 32s
          await log(`${formatAligned('⏳', 'Verifying fork:', `Attempt ${attempt}/${maxRetries} (waiting ${delay / 1000}s)...`)}`);
          await interruptibleDelay(delay);

          const reCheckResult = await quietProbe($)`gh repo view ${forkFullName} --json name 2>/dev/null`;
          if (reCheckResult.code === 0) {
            forkVerified = true;
            await log(`${formatAligned('✅', 'Fork verified:', 'Successfully confirmed fork exists')}`);
            break;
          }
        }

        if (!forkVerified) {
          await log(`${formatAligned('❌', 'Error:', 'Fork reported as existing but not found after multiple retries')}`);
          await log(`${formatAligned('', 'Suggestion:', 'GitHub may be experiencing delays - try running the command again in a few minutes')}`);
          process.exit(1);
        }
      } else {
        await log(`${formatAligned('✅', 'Fork created:', forkFullName)}`);

        // Wait a moment for fork to be ready
        await log(`${formatAligned('⏳', 'Waiting:', 'For fork to be ready...')}`);
        await interruptibleDelay(3000);
      }

      repoToClone = forkFullName;
      forkedRepo = forkFullName;
      upstreamRemote = `${owner}/${repo}`;
    }
  }

  return { repoToClone, forkedRepo, upstreamRemote };
};

// Error handling with log attachment
export const handleExecutionError = async (error, shouldAttachLogs, owner, repo, argv = {}) => {
  await log('Error executing command:', cleanErrorMessage(error));
  await log(`Stack trace: ${error.stack}`, { verbose: true });

  // If --attach-logs is enabled, try to attach failure logs
  if (shouldAttachLogs && getLogFile()) {
    await log('\n📄 Attempting to attach failure logs...');

    // Try to attach to existing PR first
    if (global.createdPR && global.createdPR.number) {
      try {
        const logUploadSuccess = await attachLogToGitHub({
          logFile: getLogFile(),
          targetType: 'pr',
          targetNumber: global.createdPR.number,
          owner,
          repo,
          $,
          log,
          sanitizeLogContent,
          verbose: argv.verbose || false,
          errorMessage: cleanErrorMessage(error),
          // Issue #1225: Pass model and tool info for PR comments
          argv,
          requestedModel: argv.originalModel || argv.model,
          tool: argv.tool || 'claude',
        });

        if (logUploadSuccess) {
          await log('📎 Failure log attached to Pull Request');
        }
      } catch (attachError) {
        reportError(attachError, {
          context: 'attach_error_log',
          prNumber: global.createdPR?.number,
          operation: 'attach_log_to_pr',
        });
        await log(`⚠️  Could not attach failure log: ${attachError.message}`, { level: 'warning' });
      }
    }
  }

  // If --auto-close-pull-request-on-fail is enabled, close the PR.
  // Issue #2492: the close comment no longer says "Logs have been attached" -
  // that was posted even without --attach-logs or after a failed upload.
  if (argv.autoClosePullRequestOnFail && global.createdPR && global.createdPR.number) {
    await log('\n🔒 Auto-closing pull request due to failure...');
    try {
      const result = await $`gh pr close ${global.createdPR.number} --repo ${owner}/${repo} --comment "Auto-closed due to execution failure."`;
      if (result.exitCode === 0) {
        await log('✅ Pull request closed successfully');
      } else {
        await log(`⚠️  Could not close pull request: ${result.stderr}`, { level: 'warning' });
      }
    } catch (closeError) {
      reportError(closeError, {
        context: 'close_pr_on_error',
        prNumber: global.createdPR?.number,
        operation: 'close_pull_request',
      });
      await log(`⚠️  Could not close pull request: ${closeError.message}`, { level: 'warning' });
    }
  }

  process.exit(1);
};

// Cleanup temporary directory
export const cleanupTempDirectory = async (tempDir, argv, limitReached) => {
  if (await evidencePending(tempDir)) {
    await log(retentionWarning, { level: 'warning' });
    return;
  }
  // Clean up temporary directory (but not when resuming, when limit reached, or when auto-continue is active)
  if (!argv.resume && !limitReached && !(argv.autoContinueLimit && global.limitResetTime)) {
    try {
      process.stdout.write('\n🧹 Cleaning up...');
      await fs.rm(tempDir, { recursive: true, force: true });
      await log(' ✅');
    } catch (cleanupError) {
      reportError(cleanupError, {
        context: 'cleanup_temp_directory',
        tempDir,
        operation: 'remove_temp_dir',
      });
      await log(' ⚠️  (failed)');
    }
  } else if (argv.resume) {
    await log(`\n📁 Keeping directory for resumed session: ${tempDir}`);
  } else if (limitReached && argv.autoContinueLimit) {
    await log(`\n📁 Keeping directory for auto-continue: ${tempDir}`);
  } else if (limitReached) {
    await log(`\n📁 Keeping directory for future resume: ${tempDir}`);
  }
};

// Execute the main solve logic with Claude
export const executeMainSolveLogic = async (tempDir, repoToClone) => {
  // Clone the repository (or fork) using gh tool with authentication
  await log(`\n${formatAligned('📥', 'Cloning repository:', repoToClone)}`);

  // This would contain the full execution logic from the original solve.mjs
  // For brevity, I'm including the structure but the full implementation would need
  // to be extracted from the original file lines 649-2779

  // The execution includes:
  // 1. Repository cloning
  // 2. Branch setup and switching
  // 3. CLAUDE.md preparation
  // 4. Claude command execution
  // 5. Result verification and PR/comment creation
  // 6. Log attachment if enabled

  // This is a placeholder - the full implementation would be extracted from solve.mjs
  throw new Error('Full execution logic implementation needed - extracted from lines 649-2779 of solve.mjs');
};

// Use getResourceSnapshot from memory-check module
export const getResourceSnapshot = memoryCheck.getResourceSnapshot;
