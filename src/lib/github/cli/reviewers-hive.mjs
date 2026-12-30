#!/usr/bin/env node
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { selectCliTarget } from '../../git-hosting/context.mjs';
import { getProvider, parseUrl } from '../../git-hosting/index.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

// Use use-m to dynamically import modules for cross-runtime compatibility
const use = await ensureUseM();

import { approved, discover, runReviewer } from './review-evidence.mjs';
const { getLinoYargsFactory, hideBin, parseCliArgumentsWithLino } = await import('../../cli/arguments.mjs');
const path = (await use('path')).default;
const fs = (await use('fs')).promises;

// Global log file reference
let logFile = null;

// Helper function to log to both console and file
const log = async (message, options = {}) => {
  const { level = 'info', verbose = false } = options;

  // Skip verbose logs unless --verbose is enabled
  if (verbose && !global.verboseMode) {
    return;
  }

  // Write to file if log file is set
  if (logFile) {
    const logMessage = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}`;
    await fs.appendFile(logFile, logMessage + '\n').catch(error => {
      logFile = null;
      console.warn('Review log unavailable. Continuing on console.', error.code);
    });
  }

  // Write to console based on level
  switch (level) {
    case 'error':
      console.error(message);
      break;
    case 'warning':
    case 'warn':
      console.warn(message);
      break;
    case 'info':
    default:
      console.log(message);
      break;
  }
};

// Configure command line arguments
const createReviewersHiveYargsConfig = yargsInstance =>
  yargsInstance
    .usage('Usage: $0 <url> [options]')
    .command('$0 <github-url>', 'Monitor pull requests for review', yargs =>
      yargs.positional('github-url', {
        type: 'string',
        description: 'GitHub, GitLab or Bitbucket repository or owner URL to monitor for reviews',
      })
    )
    .option('review-label', {
      type: 'string',
      description: 'Label to identify PRs needing review',
      default: 'needs-review',
      alias: 'l',
    })
    .option('all-prs', {
      type: 'boolean',
      description: 'Review all open pull requests regardless of labels',
      default: false,
      alias: 'a',
    })
    .option('skip-draft', {
      type: 'boolean',
      description: 'Skip draft pull requests',
      default: true,
      alias: 'd',
    })
    .option('skip-approved', {
      type: 'boolean',
      description: 'Skip pull requests that already have approvals',
      default: true,
    })
    .option('concurrency', {
      type: 'number',
      description: 'Number of concurrent review.mjs instances',
      default: 2,
      alias: 'c',
    })
    .option('reviews-per-pr', {
      type: 'number',
      description: 'Number of reviews to generate per PR (for diverse perspectives)',
      default: 1,
      alias: 'r',
    })
    .option('model', {
      type: 'string',
      description: 'Model to use for review.mjs (opus or sonnet)',
      alias: 'm',
      default: 'opus',
      choices: ['opus', 'sonnet'],
    })
    .option('focus', {
      type: 'string',
      description: 'Focus areas for reviews (security, performance, logic, style, tests, all)',
      default: 'all',
      alias: 'f',
    })
    .option('auto-approve', {
      type: 'boolean',
      description: 'Auto-approve PRs that pass review criteria',
      default: false,
    })
    .option('interval', {
      type: 'number',
      description: 'Polling interval in seconds',
      default: 300, // 5 minutes
      alias: 'i',
    })
    .option('max-prs', {
      type: 'number',
      description: 'Maximum number of PRs to process (0 = unlimited)',
      default: 0,
    })
    .option('dry-run', {
      type: 'boolean',
      description: 'List PRs that would be reviewed without actually reviewing them',
      default: false,
    })
    .option('verbose', {
      type: 'boolean',
      description: 'Enable verbose logging',
      alias: 'v',
      default: false,
    })
    .option('once', {
      type: 'boolean',
      description: 'Run once and exit instead of continuous monitoring',
      default: false,
    })
    .demandCommand(1, 'Repository or owner URL is required')
    .help('h')
    .alias('h', 'help');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  const helpYargs = createReviewersHiveYargsConfig(getLinoYargsFactory()(hideBin(process.argv)));
  helpYargs.showHelp();
  process.exit(0);
}

const argv = parseCliArgumentsWithLino({
  argv: process.argv,
  commandName: 'reviewers-hive',
  createYargsConfig: createReviewersHiveYargsConfig,
  positionalAliases: ['github-url'],
});

for (const key of ['concurrency', 'reviewsPerPr', 'interval', 'maxPrs']) {
  if (!Number.isSafeInteger(argv[key]) || argv[key] < (key === 'maxPrs' ? 0 : 1)) throw new Error('Invalid review option ' + key);
}
const githubUrl = argv['github-url'] || argv.githubUrl || argv._[0];

// Set global verbose mode
global.verboseMode = argv.verbose;

// Create log file with timestamp
const scriptDir = path.dirname(process.argv[1]);
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
logFile = path.join(scriptDir, `reviewers-hive-${timestamp}.log`);

// Create the log file immediately
await fs.writeFile(logFile, `# Reviewers-Hive.mjs Log - ${new Date().toISOString()}\n\n`);
await log(`📁 Log file: ${logFile}`);
await log('   (All output will be logged here)\n');

// Parse the target before selecting the provider.
let scope = 'repository';
let owner = null;
let repo = null;

const urlMatch = parseUrl(githubUrl);
if (!urlMatch.valid || !['repo', 'user', 'organization'].includes(urlMatch.type)) {
  await log('Error: Invalid repository or owner URL', { level: 'error' });
  await log('Provide a GitHub, GitLab or Bitbucket URL.', { level: 'error' });
  process.exit(1);
}

const host = selectCliTarget(urlMatch);
owner = urlMatch.owner;
repo = urlMatch.repo || null;

const provider = getProvider();
if (!repo) {
  scope = 'namespace';
  if (host.name === 'github') {
    const account = await provider.client.request('users/' + owner);
    if (!['Organization', 'User'].includes(account.type)) throw new Error('Invalid GitHub account type');
    scope = account.type === 'Organization' ? 'organization' : 'user';
  }
}
await log('🎯 PR Review Monitoring Configuration:');
await log(`   📍 Target: ${scope.charAt(0).toUpperCase() + scope.slice(1)} - ${owner}${repo ? `/${repo}` : ''}`);
if (argv.allPrs) {
  await log('   🏷️  Mode: ALL PULL REQUESTS (no label filter)');
} else {
  await log(`   🏷️  Label: "${argv.reviewLabel}"`);
}
if (argv.skipDraft) {
  await log('   🚫 Skipping: Draft PRs');
}
if (argv.skipApproved) {
  await log('   🚫 Skipping: Already approved PRs');
}
await log(`   🔄 Concurrency: ${argv.concurrency} parallel reviewers`);
await log(`   📊 Reviews per PR: ${argv.reviewsPerPr}`);
await log(`   🤖 Model: ${argv.model}`);
await log(`   🎯 Focus: ${argv.focus}`);
if (argv.autoApprove) {
  await log('   ✅ Auto-approve: Enabled');
}
if (!argv.once) {
  await log(`   ⏱️  Polling Interval: ${argv.interval} seconds`);
}
await log(`   ${argv.once ? '🚀 Mode: Single run' : '♾️  Mode: Continuous monitoring'}`);
if (argv.maxPrs > 0) {
  await log(`   🔢 Max PRs: ${argv.maxPrs}`);
}
if (argv.dryRun) {
  await log('   🧪 DRY RUN MODE - No actual reviewing');
}
await log('');

// Producer/Consumer Queue implementation for PRs
class PRQueue {
  constructor() {
    this.queue = [];
    this.processing = new Set();
    this.completed = new Set();
    this.failed = new Set();
    this.workers = [];
    this.isRunning = true;
  }

  // Add PR to queue if not already processed or in queue
  enqueue(prUrl) {
    if (this.failed.has(prUrl) || this.completed.has(prUrl) || this.processing.has(prUrl) || this.queue.includes(prUrl)) {
      return false;
    }
    this.queue.push(prUrl);
    return true;
  }

  // Get next PR from queue
  dequeue() {
    if (this.queue.length === 0) {
      return null;
    }
    const pr = this.queue.shift();
    this.processing.add(pr);
    return pr;
  }

  // Mark PR as completed
  markCompleted(prUrl) {
    this.processing.delete(prUrl);
    this.completed.add(prUrl);
  }

  // Mark PR as failed
  markFailed(prUrl) {
    this.processing.delete(prUrl);
    this.failed.add(prUrl);
  }

  // Get queue statistics
  getStats() {
    return {
      queued: this.queue.length,
      processing: this.processing.size,
      completed: this.completed.size,
      failed: this.failed.size,
    };
  }

  // Stop all workers
  stop() {
    this.isRunning = false;
  }
}

// Create global queue instance
const prQueue = new PRQueue();

// Worker function to review PRs from queue
async function reviewer(reviewerId) {
  await log(`🔍 Reviewer ${reviewerId} started`, { verbose: true });

  while (prQueue.isRunning) {
    const prUrl = prQueue.dequeue();

    if (!prUrl) {
      // No work available, wait a bit
      await interruptibleDelay(5000);
      continue;
    }

    await log(`\n👀 Reviewer ${reviewerId} reviewing: ${prUrl}`);

    // Review the PR multiple times if needed (for diverse perspectives)
    for (let reviewNum = 1; reviewNum <= argv.reviewsPerPr; reviewNum++) {
      if (!prQueue.isRunning) {
        prQueue.markFailed(prUrl);
        break;
      }
      if (argv.reviewsPerPr > 1) {
        await log(`   📝 Creating review ${reviewNum}/${argv.reviewsPerPr} for PR`);
      }

      try {
        if (argv.dryRun) {
          await log(`   🧪 [DRY RUN] Would execute: review.mjs "${prUrl}" --model ${argv.model} --focus ${argv.focus}${argv.autoApprove ? ' --approve' : ''}`);
          await interruptibleDelay(2000); // Simulate work
        } else {
          const startTime = Date.now();
          await runReviewer(prUrl, argv);
          await log(`   ✅ Reviewer ${reviewerId} completed ${prUrl} (${Math.round((Date.now() - startTime) / 1000)}s)`);
        }

        // Small delay between multiple reviews for same PR
        if (reviewNum < argv.reviewsPerPr) {
          await interruptibleDelay(10000);
        }
      } catch (error) {
        await log(`   ❌ Reviewer ${reviewerId} failed on ${prUrl}: ${error.message}`, { level: 'error' });
        prQueue.markFailed(prUrl);
        break; // Stop trying more reviews for this PR
      }
    }

    if (!prQueue.failed.has(prUrl)) prQueue.markCompleted(prUrl);

    // Show queue stats
    const stats = prQueue.getStats();
    await log(`   📊 Queue: ${stats.queued} waiting, ${stats.processing} reviewing, ${stats.completed} completed, ${stats.failed} failed`);
  }

  await log(`🔍 Reviewer ${reviewerId} stopped`, { verbose: true });
}

async function fetchPullRequests() {
  let prs = await discover(provider, owner, repo, argv, scope);
  if (prs.length === 0) {
    if (argv.allPrs) {
      await log('   ℹ️  No open pull requests found');
    } else {
      await log(`   ℹ️  No pull requests found with label "${argv.reviewLabel}"`);
    }
    return [];
  }

  if (argv.allPrs) {
    await log(`   📋 Found ${prs.length} open pull request(s)`);
  } else {
    await log(`   📋 Found ${prs.length} pull request(s) with label "${argv.reviewLabel}"`);
  }

  // Filter out draft PRs if option is enabled
  if (argv.skipDraft) {
    const nonDraftPrs = prs.filter(pr => !pr.isDraft);
    const draftCount = prs.length - nonDraftPrs.length;
    if (draftCount > 0) {
      await log(`   ⏭️  Filtered out ${draftCount} draft PR(s)`);
    }
    prs = nonDraftPrs;
  }

  // Apply max PRs limit if set
  let prsToProcess = prs;
  if (argv.maxPrs > 0 && prs.length > argv.maxPrs) {
    prsToProcess = prs.slice(0, argv.maxPrs);
    await log(`   🔢 Limiting to first ${argv.maxPrs} PRs`);
  }

  // Filter out PRs with approvals if option is enabled
  if (argv.skipApproved) {
    await log('   🔍 Checking for existing approvals...');
    const filteredPrs = [];

    for (const pr of prsToProcess) {
      const hasApproval = await approved(provider, parseUrl(pr.url), pr.headRefOid);
      if (hasApproval) {
        await log(`      ⏭️  Skipping (approved): ${pr.title || 'Untitled'} (${pr.url})`, { verbose: true });
      } else {
        filteredPrs.push(pr);
      }
    }

    const skippedCount = prsToProcess.length - filteredPrs.length;
    if (skippedCount > 0) {
      await log(`   ⏭️  Skipped ${skippedCount} PR(s) with existing approvals`);
    }
    prsToProcess = filteredPrs;
  }

  // In dry-run mode, show the PRs that would be reviewed
  if (argv.dryRun && prsToProcess.length > 0) {
    await log('\n   📝 PRs that would be reviewed:');
    for (const pr of prsToProcess) {
      await log(`      - ${pr.title || 'Untitled'} (${pr.url})`);
    }
  }

  return prsToProcess.map(pr => pr.url);
}

// Main monitoring loop
async function monitor() {
  await log('\n🚀 Starting Reviewers Hive Mind monitoring system...');

  // Start reviewers
  await log(`\n👀 Starting ${argv.concurrency} reviewers...`);
  for (let i = 1; i <= argv.concurrency; i++) {
    prQueue.workers.push(reviewer(i));
  }

  // Main monitoring loop
  let iteration = 0;
  while (true) {
    iteration++;
    await log(`\n🔄 Monitoring iteration ${iteration} at ${new Date().toISOString()}`);

    // Fetch PRs
    let prUrls;
    try {
      prUrls = await fetchPullRequests();
    } catch (error) {
      await log('Review discovery failed: ' + error.message, { level: 'error' });
      if (argv.once) {
        process.exitCode = 1;
        break;
      }
      await interruptibleDelay(argv.interval * 1000);
      continue;
    }

    // Add new PRs to queue
    let newPrs = 0;
    for (const url of prUrls) {
      if (prQueue.enqueue(url)) {
        newPrs++;
        await log(`   ➕ Added to review queue: ${url}`);
      }
    }

    if (newPrs > 0) {
      await log(`   📥 Added ${newPrs} new PR(s) to review queue`);
    } else {
      await log('   ℹ️  No new PRs to add (all already reviewed or in queue)');
    }

    // Show current stats
    const stats = prQueue.getStats();
    await log('\n📊 Current Status:');
    await log(`   📋 Queued: ${stats.queued}`);
    await log(`   ⚙️  Reviewing: ${stats.processing}`);
    await log(`   ✅ Completed: ${stats.completed}`);
    await log(`   ❌ Failed: ${stats.failed}`);

    // If running once, wait for queue to empty then exit
    if (argv.once) {
      await log('\n🏁 Single run mode - waiting for review queue to empty...');

      while (stats.queued > 0 || stats.processing > 0) {
        await interruptibleDelay(5000);
        const currentStats = prQueue.getStats();
        if (currentStats.queued !== stats.queued || currentStats.processing !== stats.processing) {
          await log(`   ⏳ Waiting... Queue: ${currentStats.queued}, Reviewing: ${currentStats.processing}`);
        }
        Object.assign(stats, currentStats);
      }

      if (stats.failed) process.exitCode = 1;
      await log(stats.failed ? 'Review queue finished with failures.' : argv.dryRun ? 'Dry run complete.' : '✅ All PRs reviewed!');
      await log(`   Completed: ${stats.completed}`);
      await log(`   Failed: ${stats.failed}`);
      break;
    }

    // Wait for next iteration
    await log(`\n⏰ Next check in ${argv.interval} seconds...`);
    await interruptibleDelay(argv.interval * 1000);
  }

  // Stop reviewers
  prQueue.stop();
  await Promise.all(prQueue.workers);

  await log('\n👋 Reviewers Hive Mind monitoring stopped');
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  await log('\n\n🛑 Received interrupt signal, shutting down gracefully...');
  prQueue.stop();
  await Promise.all(prQueue.workers);
  process.exit(130);
});

process.on('SIGTERM', async () => {
  await log('\n\n🛑 Received termination signal, shutting down gracefully...');
  prQueue.stop();
  await Promise.all(prQueue.workers);
  process.exit(143);
});

// Start monitoring
try {
  await monitor();
} catch (error) {
  await log(`\n❌ Fatal error: ${error.message}`, { level: 'error' });
  process.exit(1);
}
