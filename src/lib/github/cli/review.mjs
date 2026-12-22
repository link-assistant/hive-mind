#!/usr/bin/env node
import { selectCliTarget } from '../../git-hosting/context.mjs';
import { parseUrl } from '../../git-hosting/urls.mjs';
import { SHARE_GEOLOCATION_OPTION } from '../../prompts/geolocation-policy.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { log, setLogFile, getLogFile, formatAligned, extractToolErrorCore, setupStdioLogInterceptor } from '../../../lib.mjs';

setupStdioLogInterceptor();

// Early exit paths - handle these before loading all modules to speed up testing
const earlyArgs = process.argv.slice(2);

if (earlyArgs.includes('--version')) {
  const { getVersion } = await import('../../version/index.mjs');
  try {
    const version = await getVersion();
    console.log(version);
  } catch {
    console.error('Error: Unable to determine version');
    process.exit(1);
  }
  process.exit(0);
}

if (earlyArgs.includes('--help') || earlyArgs.includes('-h')) {
  // Show help and exit
  console.log('Usage: review.mjs <pr-url> [options]');
  console.log('\nOptions:');
  console.log('  --version               Show version number');
  console.log('  --help, -h              Show help');
  console.log('  --resume, -r            Resume from a previous session ID');
  console.log('  --dry-run, -n           Prepare everything but do not execute Claude');
  console.log('  --model, -m             Model to use (opus, sonnet, or full model ID) [default: opus]');
  console.log('  --focus, -f             Focus areas for review [default: all]');
  console.log('  --approve               If review passes, approve the PR');
  console.log(`  --share-geolocation ${SHARE_GEOLOCATION_OPTION.description}`);
  console.log('  --verbose, -v           Enable verbose logging');
  console.log('  --execute-tool-with-bun Execute the AI tool using bunx (experimental) [default: false]');
  process.exit(0);
}

// Use use-m to dynamically import modules for cross-runtime compatibility
const use = await ensureUseM();

// Use command-stream for consistent $ behavior across runtimes
const { $: __rawDollar$ } = await use('command-stream');
const { wrapDollarWithGhRetry } = await import('../rate-limit.mjs');
const $ = wrapDollarWithGhRetry(__rawDollar$);
const os = (await use('os')).default;
const path = (await use('path')).default;
const fs = (await use('fs')).promises;

// Import shared functions from lib.mjs to follow DRY principle
import { parseCliArgumentsWithLino } from '../../cli/arguments.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { ensureAuthenticatedGitTransport } from '../repositories/git-auth-transport.mjs'; // issue #2192
import * as memoryCheck from '../../../memory-check.mjs';

// Import Claude execution functions
import { executeClaudeCommand } from '../../agents/tools/claude.mjs';
import { defaultModels, getClaudeModelChoices, buildModelOptionDescription } from '../../../models/index.mjs';

// Configure command line arguments - GitHub PR URL as positional argument
const createReviewYargsConfig = yargsInstance =>
  yargsInstance
    .usage('Usage: $0 <pr-url> [options]')
    .command('$0 <pr-url>', 'Review a GitHub pull request', yargs =>
      yargs.positional('pr-url', {
        type: 'string',
        description: 'The GitHub pull request URL to review',
      })
    )
    .option('share-geolocation', SHARE_GEOLOCATION_OPTION)
    .option('resume', {
      type: 'string',
      description: 'Resume from a previous session ID (when limit was reached)',
      alias: 'r',
    })
    .option('dry-run', {
      type: 'boolean',
      description: 'Prepare everything but do not execute Claude',
      alias: 'n',
    })
    .option('model', {
      type: 'string',
      description: buildModelOptionDescription(),
      alias: 'm',
      default: defaultModels.claude,
      choices: getClaudeModelChoices(),
    })
    .option('focus', {
      type: 'string',
      description: 'Focus areas for review (security, performance, logic, style, tests)',
      alias: 'f',
      default: 'all',
    })
    .option('approve', {
      type: 'boolean',
      description: 'If review passes, approve the PR',
      default: false,
    })
    .option('verbose', {
      type: 'boolean',
      description: 'Enable verbose logging for debugging',
      alias: 'v',
      default: false,
    })
    .option('execute-tool-with-bun', {
      type: 'boolean',
      description: 'Execute the AI tool using bunx (experimental, may improve speed and memory usage)',
      default: false,
    })
    .option('language', {
      type: 'string',
      description: 'Default language for both --ui-language and --work-language (en, ru, zh, hi). Defaults to detected system locale.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .option('ui-language', {
      type: 'string',
      description: 'Language for user-facing output (en, ru, zh, hi). Defaults to --language.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .option('work-language', {
      type: 'string',
      description: 'Working language passed to the AI tool (en, ru, zh, hi). Defaults to --language.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .check(parsed => {
      if (!parsed['pr-url'] && !parsed.prUrl && !parsed._?.[0]) {
        throw new Error('The GitHub pull request URL is required');
      }
      return true;
    })
    .parserConfiguration({
      'boolean-negation': true,
    })
    .help('h')
    .alias('h', 'help')
    // Use yargs built-in strict mode to reject unrecognized options
    // This prevents issues like #453 and #482 where unknown options are silently ignored
    .strict();

const argv = parseCliArgumentsWithLino({
  argv: process.argv,
  commandName: 'review',
  createYargsConfig: createReviewYargsConfig,
  positionalAliases: ['pr-url'],
});

const prUrl = argv['pr-url'] || argv.prUrl || argv._[0];

// Set global verbose mode for log function
global.verboseMode = argv.verbose;

// Initialize i18n based on --language / --ui-language / --work-language
const { initI18n } = await import('../../i18n/i18n.mjs');
await initI18n({
  language: argv.language,
  uiLanguage: argv.uiLanguage,
  workLanguage: argv.workLanguage,
});

// Create permanent log file immediately with timestamp
const scriptDir = path.dirname(process.argv[1]);
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const logFilePath = path.join(scriptDir, `review-${timestamp}.log`);
setLogFile(logFilePath);

// Create the log file immediately
await fs.writeFile(logFilePath, `# Review.mjs Log - ${new Date().toISOString()}\n\n`);
await log(`📁 Log file: ${logFilePath}`);
await log('   (All output will be logged here)\n');

const target = parseUrl(prUrl);
if (!target.valid || target.type !== 'pull') {
  await log('Error: Please provide a valid pull request or merge request URL (e.g., https://github.com/owner/repo/pull/123)', {
    level: 'error',
  });
  process.exit(1);
}

// Determine claude command path based on --execute-tool-with-bun option
// When enabled, uses 'bunx claude' which may improve speed and memory usage
const claudePath = argv.executeToolWithBun ? 'bunx claude' : process.env.CLAUDE_PATH || 'claude';

// Extract repository and PR number from URL
const host = selectCliTarget(target);
const { owner, repo, number: prNumber } = target;

// Create or find temporary directory for cloning the repository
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
    tempDir = path.join(os.tmpdir(), `gh-pr-reviewer-resume-${argv.resume}-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    await log(`Creating new temporary directory for resumed session: ${tempDir}`);
  } catch (err) {
    reportError(err, {
      context: 'resume_session_lookup',
      sessionId: argv.resume,
    });
    await log(`Warning: Session log for ${argv.resume} not found, but continuing with resume attempt`);
    tempDir = path.join(os.tmpdir(), `gh-pr-reviewer-resume-${argv.resume}-${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });
    await log(`Creating temporary directory for resumed session: ${tempDir}`);
  }
} else {
  tempDir = path.join(os.tmpdir(), `gh-pr-reviewer-${Date.now()}`);
  await fs.mkdir(tempDir, { recursive: true });
  await log(`Creating temporary directory: ${tempDir}\n`);
}

let limitReached = false;

try {
  // Get PR details first
  await log('📊 Getting pull request details...');
  // Issue #2135: `mirror: false`. The answer is a JSON object holding the whole
  // description and every changed file - it is written to a file for the AI
  // tool and summarised in words below, so echoing it into the log only grew
  // the log that is later attached to the pull request.
  const prDetailsResult = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(90_000) })`gh pr view ${prUrl} --json title,body,headRefName,baseRefName,author,number,state,files`;

  if (prDetailsResult.code !== 0) {
    await log('Error: Failed to get PR details', { level: 'error' });
    await log(prDetailsResult.stderr?.toString() ? prDetailsResult.stderr.toString() : 'Unknown error', { level: 'error' });
    process.exit(1);
  }

  const prDetails = JSON.parse(prDetailsResult.stdout.toString());

  await log(`\n📄 Pull Request: #${prDetails.number} - ${prDetails.title}`);
  await log(`👤 Author: ${prDetails.author.login}`);
  await log(`🌿 Branch: ${prDetails.headRefName} → ${prDetails.baseRefName}`);
  await log(`📊 State: ${prDetails.state}`);
  await log(`📝 Files changed: ${prDetails.files.length}`);

  // Clone the repository using gh tool with authentication
  // Issue #2192: authenticate the git transport first. `gh repo clone` of a
  // public repository sends no Authorization header (the credential helper is
  // only consulted after a 401, and github.com answers 200), so without this the
  // clone is anonymous and can be refused by GitHub's unauthenticated-download limiter.
  await ensureAuthenticatedGitTransport({ $, log, reason: 'review clone' });
  await log(`\nCloning repository ${owner}/${repo} using ${host.displayName}...\n`);
  const { cloneRepository } = await import('../repositories/repository.mjs');
  await cloneRepository(`${owner}/${repo}`, tempDir, argv, owner, repo);

  // Set up git authentication using gh
  const authSetupResult = host.name === 'github' ? await $({ cwd: tempDir, signal: AbortSignal.timeout(30_000) })`gh auth setup-git 2>&1` : { code: 0 };
  if (authSetupResult.code !== 0) {
    await log('Note: gh auth setup-git had issues, continuing anyway\n');
  }

  // Fetch and checkout the PR branch
  await log(`🔀 Fetching and checking out PR branch: ${prDetails.headRefName}`);
  const fetchResult = await $({ cwd: tempDir, signal: AbortSignal.timeout(180_000) })`gh pr checkout ${prNumber}`;

  if (fetchResult.code !== 0) {
    await log('Error: Failed to checkout PR branch', { level: 'error' });
    await log(fetchResult.stderr?.toString() ? fetchResult.stderr.toString() : 'Unknown error', { level: 'error' });
    process.exit(1);
  }

  await log('✅ Successfully checked out PR branch\n');

  // Get the diff for the PR
  await log('📝 Getting PR diff...');
  // Issue #2135: `mirror: false`. The diff is saved to a file (below) and its
  // size is reported in words; mirroring it copied a whole pull-request diff
  // into the session log, which is exactly the growth that ended one run with
  // an out-of-memory abort.
  const diffResult = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(90_000) })`gh pr diff ${prUrl}`;

  if (diffResult.code !== 0) {
    await log('Error: Failed to get PR diff', { level: 'error' });
    await log(diffResult.stderr?.toString() ? diffResult.stderr.toString() : 'Unknown error', { level: 'error' });
    process.exit(1);
  }

  const prDiff = diffResult.stdout.toString();
  await log(`✅ Got PR diff (${prDiff.length} characters)\n`);

  // Save diff to a file for reference
  const diffFile = path.join(tempDir, 'pr-diff.patch');
  await fs.writeFile(diffFile, prDiff);
  await log(`📄 Diff saved to: ${diffFile}\n`);

  const prompt = promptText('prompt.templates.review.prompt.text1', { prUrl: String(prUrl), prNumber: String(prNumber), owner: String(owner), repo: String(repo), tempDir: String(tempDir), diffFile: String(diffFile), value7: String(argv.focus), value8: String(argv.approve) });

  const systemPrompt = promptText('prompt.system.templates.review.systemPrompt.text4', { prUrl: String(prUrl), diffFile: String(diffFile), prNumber: String(prNumber), tempDir: String(tempDir), value6: String(argv.focus === 'all' ? promptText('prompt.system.templates.review.systemPrompt.text2') : promptText('prompt.system.templates.review.systemPrompt.text3', { value1: String(argv.focus) })), value10: String(argv.approve ? 'approve' : 'comment'), owner: String(owner), repo: String(repo) });

  // Execute claude command from the cloned repository directory
  await log(`\n🤖 Executing Claude (${argv.model.toUpperCase()}) for PR review...`);

  // If dry-run, exit here
  if (argv.dryRun) {
    await log('✅ Command preparation complete');
    await log(`📂 Repository cloned to: ${tempDir}`);
    await log(`🔀 PR branch checked out: ${prDetails.headRefName}`);
    process.exit(0);
  }

  // Change to the temporary directory before executing
  process.chdir(tempDir);

  // Use the shared executeClaudeCommand function from lib/agents/tools/claude.mjs
  // This ensures consistent NDJSON parsing, error handling, and retry logic across all commands
  const result = await executeClaudeCommand({
    tempDir,
    branchName: prDetails.headRefName,
    prompt,
    systemPrompt,
    argv,
    log,
    setLogFile,
    getLogFile,
    formatAligned,
    getResourceSnapshot: memoryCheck.getResourceSnapshot,
    forkedRepo: null,
    feedbackLines: [],
    claudePath,
    $,
  });

  const { success: commandSuccess, sessionId, limitReached: limitReachedResult } = result;
  limitReached = limitReachedResult;

  // Handle command failure
  if (!commandSuccess) {
    // Issue #1845: surface the core error (e.g. "API Error: ...") instead of just a generic message.
    const reviewErrorCore = extractToolErrorCore({ toolResult: result });
    await log(`\n❌ Command execution failed${reviewErrorCore ? ` with ${reviewErrorCore}` : '. Check the log file for details.'}`);
    await log(`📁 Log file: ${getLogFile()}`);
    process.exit(1);
  }

  // Show summary of session and log file
  await log('\n=== Review Summary ===');

  if (sessionId) {
    await log(`✅ Session ID: ${sessionId}`);
    await log(`✅ Complete log file: ${getLogFile()}`);

    if (limitReached) {
      await log('\n⏰ LIMIT REACHED DETECTED!');
      await log('\n🔄 To resume when limit resets, use:\n');
      await log(`../../../review.mjs "${prUrl}" --resume ${sessionId}`);
      await log('\n   This will continue from where it left off with full context.\n');
    } else {
      // Check if review was submitted
      await log('\n🔍 Checking for submitted review...');

      try {
        // Get reviews for the PR
        const me = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(90_000) })`gh api user --jq .login`;
        const filter = '.[] | select(.user.login == ' + JSON.stringify(me.stdout.toString().trim()) + ') | {state, submitted_at}';
        const reviewsResult = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(90_000) })`gh api repos/${owner}/${repo}/pulls/${prNumber}/reviews --paginate --jq ${filter}`;

        if (reviewsResult.code === 0 && reviewsResult.stdout.toString().trim()) {
          await log(`✅ Review has been submitted to PR #${prNumber}`);
          await log(`📍 View at: ${prUrl}`);
        } else {
          await log('ℹ️  Review may be pending or saved as draft');
        }
      } catch (error) {
        reportError(error, {
          context: 'verify_review_status',
          prNumber,
          level: 'warning',
        });
        await log('⚠️  Could not verify review status');
      }

      // Show command to resume session in interactive mode
      await log('\n💡 To continue this session in Claude Code interactive mode:\n');
      await log(`   (cd ${tempDir} && claude --resume ${sessionId})`);
      await log('');
    }
  } else {
    await log('❌ No session ID extracted');
    await log(`📁 Log file available: ${getLogFile()}`);
  }

  await log('\n✨ Review process complete. Check the PR for review comments.');
  await log(`📍 Pull Request: ${prUrl}`);
} catch (error) {
  reportError(error, {
    context: 'review_execution',
    prUrl: prUrl,
  });
  await log('Error executing review:', error.message, { level: 'error' });
  process.exit(1);
} finally {
  // Clean up temporary directory (but not when resuming or when limit reached)
  if (!argv.resume && !limitReached) {
    try {
      process.stdout.write('\n🧹 Cleaning up...');
      await fs.rm(tempDir, { recursive: true, force: true });
      await log(' ✅');
    } catch (cleanupError) {
      reportError(cleanupError, {
        context: 'cleanup_temp_dir',
        level: 'warning',
        tempDir,
      });
      await log(' ⚠️  (failed)');
    }
  } else if (argv.resume) {
    await log(`\n📁 Keeping directory for resumed session: ${tempDir}`);
  } else if (limitReached) {
    await log(`\n📁 Keeping directory for future resume: ${tempDir}`);
  }
}
