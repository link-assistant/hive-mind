#!/usr/bin/env node
import '../lib/docker/isolation/task-exec.mjs';
import { checkTaskStop } from '../lib/cli/tasks/pause-marker.mjs';
import { markShutdownInProgress } from '../lib/runtime/interruptible-sleep.mjs';
import { selectCliTarget } from '../lib/git-hosting/context.mjs';

/**
 * `/fix` command (issues #1733 and #2184).
 *
 * Generate maintenance issues and optionally hand them off to `/solve`.
 *
 *   --all                       Bounded CI/CD and dependency maintenance (#4458)
 *   --ci-cd                     CI/CD remediation (issue #1733)
 *   --update-all-dependencies   Update every dependency in every language
 *                               (issue #2184)
 *
 *   fix.mjs <github-repository-url> --ci-cd [solve options...]
 *   fix.mjs <github-repository-url> --update-all-dependencies [solve options...]
 *
 * Every option `/fix` does not consume itself (e.g. --tool, --model, --think)
 * is forwarded to `/solve`.
 */

import path from 'path';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { openFixCheckpoint, resumeFixArgs, solveReceipt } from '../lib/cli/fix/checkpoint.mjs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { getSolveNoChangesExitCode } from '../lib/cli/solve/exit-codes.mjs';
import { runFixAll } from '../lib/cli/fix/all.mjs';
import { FIX_MODE_ALL, FIX_MODE_CI_CD, FIX_MODE_UPDATE_ALL_DEPENDENCIES, FIX_MODES, buildSolveArgs, partitionFixArgs } from '../lib/cli/fix/args.mjs';
import { summarizeRunFailures } from '../lib/cli/fix/ci-cd.mjs';
import { describeChildExit } from '../lib/runtime/child-exit.mjs';
import { createCiCdIssue, prepareCiCdIssue } from '../lib/cli/fix/ci-cd-issue.mjs';
import { createUpdateDependenciesIssue, prepareUpdateDependenciesIssue } from '../lib/cli/fix/update-dependencies-issue.mjs';
import { setupStdioLogInterceptor } from '../lib.mjs';
import { resolveFixDependencyReporting } from '../lib/cli/fix/report-dependencies.mjs';
import { commentCiWaitResult, waitForDefaultBranchCi } from '../lib/github/fix/ci-wait.mjs';
import { createCiProgressReporter, fixProgressLogLine, formatDurationShort } from '../lib/cli/fix/progress.mjs';
import { parseCreatedTaskIssueOutput, withRepository } from '../lib/github/task/issue-receipts.mjs';
import { refreshTaskIssue } from '../lib/github/task/issue-creation.mjs';
import { settleDependabotCi } from '../lib/github/fix/dependabot-ci.mjs';
import { reconcileDependabot, outstandingDependabot, summarizeDependabotPullRequests } from '../lib/github/fix/dependabot-merge.mjs';

setupStdioLogInterceptor();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function printHelp() {
  console.log(`Usage: fix.mjs <github-repository-url> <mode> [options]

Automatically generate an issue for a repository and hand it off to /solve.

Modes (exactly one is required):
  --all                       Repair CI/CD, update dependencies, then repair
                              any CI/CD regressions (up to 3 passes per phase)
  --ci-cd                     Generate a CI/CD remediation issue (alias --cd-cd)
  --update-all-dependencies   Generate an issue to update every dependency in
                              every language used by the repository

Options:
  --dry-run          Print the issue that would be created without creating it
  --no-solve         Create the issue but do not start /solve on it
  --no-wait-for-ci   Skip waiting before /solve. Pending CI/CD still blocks
                     --all from proceeding to dependency updates.
  --ci-wait-timeout <minutes>
                     Longest wait for the default branch CI/CD (default: 60)
  --repeat-on-major-minor
                     --all only: repeat updates after detected major or minor
                     dependency upgrades land (off by default)
  --no-merge-dependabot-prs
                     Skip merging and repeating for open
                     Dependabot pull requests before creating the issue (by
                     default they are merged without waiting for CI/CD;
                     conflicting ones are closed when superseded by the
                     default branch, otherwise recreated by Dependabot)
  --dependabot-wait-timeout <minutes>
                     Longest wait for
                     Dependabot to rebase or recreate its pull requests and
                     for the checks a branch rule requires before merging
                     (default: 30; 0 does not wait)
  --no-report-dependencies-issues
                     Disable upstream reporting during dependency updates
  --version          Show version number
  --help, -h         Show help

All other options (e.g. --tool, --model, --think) are forwarded to /solve.

Examples:
  fix.mjs owner/repo --all --repeat-on-major-minor
  fix.mjs https://github.com/owner/repo --ci-cd
  fix.mjs https://gitlab.com/group/project --ci-cd --tool codex --model gpt-5.5
  fix.mjs https://bitbucket.org/workspace/project --update-all-dependencies
  fix.mjs owner/repo --update-all-dependencies --dry-run
  fix.mjs owner/repo --update-all-dependencies --no-merge-dependabot-prs
  fix.mjs owner/repo --ci-cd --think max --no-solve
  fix.mjs owner/repo --ci-cd --ci-wait-timeout 30`);
}

function resolveSolveCommand() {
  return path.join(__dirname, 'solve.mjs');
}

/**
 * Per-mode wiring: how the issue is prepared, created and summarized.
 *
 * Keeping the two modes' differences in data means the flow below (validate →
 * prepare → dry-run → create → solve) is written once, so a change to the
 * handoff cannot apply to one mode and silently skip the other.
 */
const MODE_HANDLERS = {
  [FIX_MODE_CI_CD]: {
    prepare: prepareCiCdIssue,
    create: createCiCdIssue,
    summarize: prepared => {
      const { total, failing } = summarizeRunFailures(prepared.runs);
      return [`Default branch: ${prepared.defaultBranch || 'unknown'}`, `Latest commit:  ${prepared.commit?.sha ? prepared.commit.sha.slice(0, 7) : 'unknown'}`, `CI/CD runs:     ${total} (${failing} not passing)${prepared.runsSource === 'branch' ? ' [recent branch runs]' : ''}`];
    },
  },
  [FIX_MODE_UPDATE_ALL_DEPENDENCIES]: {
    prepare: prepareUpdateDependenciesIssue,
    create: createUpdateDependenciesIssue,
    summarize: prepared => {
      const manifests = prepared.ecosystems.reduce((sum, entry) => sum + entry.manifests.length, 0);
      return [summarizeDependabotPullRequests(prepared.dependabot), `Default branch: ${prepared.defaultBranch || 'unknown'}`, `Latest commit:  ${prepared.commit?.sha ? prepared.commit.sha.slice(0, 7) : 'unknown'}`, `Ecosystems:     ${prepared.ecosystems.length} (${manifests} manifest file(s))${prepared.filesTruncated ? ' [file listing truncated by the provider]' : ''}`, `                ${prepared.ecosystems.map(entry => entry.ecosystem.label).join(', ') || 'none detected'}`];
    },
  },
};

const cancellation = new AbortController();
const { signal } = cancellation;
for (const name of ['SIGTERM', 'SIGINT'])
  process.once(name, () => {
    markShutdownInProgress(name);
    cancellation.abort();
  });

async function main() {
  await checkTaskStop(signal);
  const rawArgs = process.argv.slice(2);

  if (rawArgs.includes('--version')) {
    const { getVersion } = await import('../lib/version/index.mjs');
    try {
      console.log(await getVersion());
    } catch {
      console.error('Error: Unable to determine version');
      process.exit(1);
    }
    return;
  }

  if (rawArgs.length === 0 || rawArgs.includes('--help') || rawArgs.includes('-h')) {
    printHelp();
    process.exit(rawArgs.length === 0 ? 1 : 0);
  }

  const parsed = partitionFixArgs(rawArgs);

  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(`❌ ${error}`);
    process.exit(1);
  }

  if (parsed.modes.length === 0) {
    console.error(`❌ /fix requires a mode. Pass one of: ${FIX_MODES.map(mode => mode.flag).join(', ')}.`);
    process.exit(1);
  }

  if (parsed.modes.length > 1) {
    // Each mode creates its own issue with its own solve options, so combining
    // them would silently produce one issue and drop the other mode's prompt.
    console.error(`❌ /fix accepts one mode at a time; got ${parsed.modes.map(mode => `--${mode}`).join(' and ')}. Run /fix once per mode.`);
    process.exit(1);
  }

  const label = `--${parsed.mode}`;

  if (!parsed.repository) {
    console.error(`❌ Missing or invalid GitHub, GitLab or Bitbucket repository URL. Provide it as the first argument, e.g. fix.mjs https://github.com/owner/repo ${label}`);
    process.exit(1);
  }

  const repository = parsed.repository;
  selectCliTarget(repository.url);
  console.log(`🔧 /fix ${label} for ${repository.fullName}`);

  const checkpoint = parsed.runSolve && !parsed.dryRun ? await openFixCheckpoint(rawArgs) : null;
  if (parsed.mode === FIX_MODE_ALL) await runFixAll(parsed, (mode, prepared) => runMode({ ...parsed, mode }, prepared, true, checkpoint), { checkpoint });
  else await runMode(parsed, null, false, checkpoint);
  await checkTaskStop(signal);
  await checkpoint?.clear();
}

async function runMode(parsed, draft, maintenance = false, checkpoint) {
  const pass = checkpoint ? (checkpoint.state.pass ??= {}) : {};
  const save = () => checkpoint?.save();
  const { repository } = parsed;
  const handler = MODE_HANDLERS[parsed.mode];
  const verbose = parsed.passthrough.includes('--verbose');
  // Issue #3413: open Dependabot pull requests are merged (listed on --dry-run)
  // before the issue is prepared, without waiting for their CI/CD.
  const modeOptions = parsed.mode === FIX_MODE_UPDATE_ALL_DEPENDENCIES ? { signal, reportDependenciesIssues: resolveFixDependencyReporting(parsed.passthrough), mergeDependabotPrs: parsed.mergeDependabotPrs, dependabotWaitTimeoutMs: Math.round(parsed.dependabotWaitTimeoutMinutes * 60 * 1000), dryRun: parsed.dryRun, verbose } : {};
  const log = message => console.log(message);
  if (modeOptions.mergeDependabotPrs && checkpoint) {
    pass.dependabotDeadline ??= Date.now() + modeOptions.dependabotWaitTimeoutMs;
    modeOptions.dependabotWaitTimeoutMs = Math.max(0, pass.dependabotDeadline - Date.now());
    modeOptions.dependabot = pass.dependabot;
    modeOptions.onDependabot = async result => {
      pass.dependabot = result;
      await save();
    };
    await save();
  }
  await checkTaskStop(signal);
  let prepared = pass.prepared ?? draft ?? (await handler.prepare({ repository, ...modeOptions, log }));
  const remember = async () => {
    if (!checkpoint) return;
    // The manifest inventory is not used after the body has been built.
    pass.prepared = { body: prepared.body, title: prepared.title, dependabot: prepared.dependabot, defaultBranch: prepared.defaultBranch };
    delete pass.dependabot;
    delete pass.draft;
    await save();
  };
  if (!pass.prepared) {
    for (const line of handler.summarize(prepared)) console.log('   ' + line);
    await remember();
  }
  const pendingPulls = () => outstandingDependabot(prepared.dependabot).map(pr => pr.number);
  const reconcile = async issue => {
    if (!pendingPulls().length) return;
    if (!(await reconcileDependabot({ signal, repository, result: prepared.dependabot, log }))) return;
    const previousBody = prepared.body;
    prepared = await handler.prepare({ repository, ...modeOptions, dependabot: prepared.dependabot, log: issue ? null : log });
    if (issue) await refreshTaskIssue({ repository, existing: issue, body: prepared.body, previousBody, log });
    await remember();
  };

  if (parsed.dryRun) {
    console.log('\n--- DRY RUN: issue that would be created ---\n');
    console.log(`Title: ${prepared.title}\n`);
    console.log(prepared.body);
    return;
  }

  console.log('\n📝 Creating issue (or reusing the open one of an earlier run)...');
  if (!pass.issue) await reconcile();
  await checkTaskStop(signal);
  const issue =
    pass.issue ??
    (await handler.create({
      repository,
      prepared,
      log: message => console.log(message),
      verbose,
    }));
  if (!Number.isSafeInteger(issue.number)) throw new Error('Missing /fix issue identity');
  withRepository(repository, () => parseCreatedTaskIssueOutput(issue.url, repository, issue.number));
  pass.issue = { url: issue.url, number: issue.number, reused: true };
  await save();
  console.log(issue.reused ? `♻️  Reusing the open issue of an earlier run${issue.refreshed ? ' (body refreshed)' : ''}: ${issue.url}` : `✅ Created issue: ${issue.url}`);
  const branch = prepared.defaultBranch || null;
  // Issue #3326: `[HIVE-MIND FIX]` lines let the Telegram bot show each phase.
  console.log(fixProgressLogLine({ phase: 'issue-created', issueUrl: issue.url, branch }));

  const settle = () => settleDependabotCi({ repository, result: prepared.dependabot, log, verbose });
  let solveArgs = buildSolveArgs({ issueUrl: issue.url, passthrough: parsed.passthrough, mode: parsed.mode });

  if (!parsed.runSolve) {
    await checkTaskStop(signal);
    await settle();
    console.log('ℹ️  --no-solve set; skipping /solve. Run it manually with:');
    console.log(`   solve ${solveArgs.join(' ')}`);
    return;
  }

  // Issue #3326: the issue is created right away, but /solve starts only once
  // the default branch CI/CD has finished.
  let ciOutcome = pass.ci?.outcome ?? 'skipped';
  let ciWaitedMs = pass.ci?.waitedMs ?? 0;
  if (parsed.waitForCi && !pass.ci) {
    pass.startedAt ??= Date.now();
    await save();
    const timeoutMs = Math.round(parsed.ciWaitTimeoutMinutes * 60 * 1000);
    console.log(`\n⏳ Waiting for CI/CD on ${branch || 'the default branch'} to finish before starting /solve (timeout: ${formatDurationShort(timeoutMs)}; pass --no-wait-for-ci to skip)...`);
    const report = createCiProgressReporter({ issueUrl: issue.url, branch, timeoutMs, outstanding: pendingPulls(), log });
    const result = await waitForDefaultBranchCi({
      signal,
      repository,
      branch,
      startedAt: pass.startedAt,
      timeoutMs,
      verbose,
      sawPending: pass.pending,
      onProgress: async event => {
        if (!pass.pending) {
          pass.pending = true;
          await save();
        }
        report(event);
      },
    });
    ciOutcome = result.outcome;
    ciWaitedMs = result.waitedMs;
    // The comment is informational. Never repeat a POST whose reply was lost.
    pass.ci = { outcome: ciOutcome, waitedMs: ciWaitedMs };
    await save();
    const summary = { idle: 'no CI/CD running', finished: `CI/CD finished after ${formatDurationShort(result.waitedMs)}`, timeout: `CI/CD still running after ${formatDurationShort(result.waitedMs)}; starting anyway`, unknown: 'could not check CI/CD; starting anyway', actions_disabled: `${result.message} The queued runs will never start; starting anyway` }[result.outcome];
    console.log(`${result.outcome === 'idle' || result.outcome === 'finished' ? '✅' : '⚠️ '} ${summary}`);
    console.log(fixProgressLogLine({ phase: 'ci-finished', issueUrl: issue.url, branch, outcome: result.outcome, waitedMs: result.waitedMs, timeoutMs }));
    if (result.outcome === 'finished' || result.outcome === 'timeout') {
      await checkTaskStop(signal);
      if (await commentCiWaitResult({ issueUrl: issue.url, branch, result })) console.log('   Posted the latest CI/CD results to the issue.');
    }
  }
  await reconcile(issue);
  await settle();
  const solveFinished = code => code === 0 || (maintenance && code === getSolveNoChangesExitCode());
  if (checkpoint) {
    const code = pass.exitCode ?? (await solveReceipt(checkpoint.dir, pass.handoff));
    if (solveFinished(code)) return;
    if (code === getSolveNoChangesExitCode()) throw new Error(describeChildExit({ command: 'solve', code }));
    try {
      solveArgs = resumeFixArgs(solveArgs, pass, checkpoint.restore, repository);
      if (pass.handoff) await access(path.join(checkpoint.restore.workspace, '.git'));
    } catch (error) {
      error.fixCheckpointBlocked = true;
      throw error;
    }
    if (!pass.handoff) {
      pass.handoff = randomUUID();
      await save();
      checkpoint.mark();
    }
  }
  console.log(fixProgressLogLine({ outstanding: pendingPulls(), phase: 'solving', issueUrl: issue.url, branch, ciOutcome, waitedMs: ciWaitedMs }));
  const completed = async () => {
    pass.exitCode = 0;
    await save();
    await checkTaskStop(signal);
    await reconcile(issue);
    await checkTaskStop(signal);
    await settle();
  };
  const { routing } = await import('../orchestrator/lib/options.mjs');
  const { endpoint, args } = routing(solveArgs);
  if (endpoint) {
    await checkTaskStop(signal);
    const { submit, hiveDispatcher } = await import('../orchestrator/lib/client.mjs');
    await checkTaskStop(signal);
    if (!maintenance) return submit(endpoint, 'solve', args);
    // The next gate needs the result of this solve, not just a queue receipt.
    const code = await hiveDispatcher(endpoint, false)(args);
    if (!solveFinished(code)) throw new Error(describeChildExit({ command: 'Orchestrated solve', code }));
    return completed();
  }
  const solveCommand = resolveSolveCommand();
  console.log(`\n🚀 Starting /solve: solve ${solveArgs.join(' ')}`);

  await checkTaskStop(signal);
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [solveCommand, ...solveArgs], {
      stdio: 'inherit',
      env: checkpoint ? { ...process.env, HIVE_MIND_FIX_RESTORE: '', HIVE_MIND_FIX_RECEIPT: checkpoint.id + '/' + pass.handoff } : process.env,
    });
    const stopChild = () => child.kill('SIGTERM');
    signal.addEventListener('abort', stopChild, { once: true });
    child.once('close', () => signal.removeEventListener('abort', stopChild));
    child.on('error', reject);
    // Issue #2135: `signal` used to be dropped here, so a solve child that
    // aborted on a V8 heap limit was reported as "solve exited with code null".
    child.on('close', (code, signal) => {
      if (solveFinished(code)) resolve();
      else reject(new Error(describeChildExit({ command: 'solve', code, signal })));
    });
  });
  await checkTaskStop(signal);
  await completed();
}

main().catch(async error => {
  if (signal.aborted || error.name === 'AbortError') {
    console.error('Stopped by operator. Retaining /fix checkpoint and workspace.');
    process.exit(143);
  }
  // Issue #2092: printing only error.message hid the SyntaxError cause of the
  // use-m load failure, leaving the run log undiagnosable.
  const { formatFatalError } = await import('../lib/runtime/errors/error-formatting.mjs');
  const { sanitizeTerminalText } = await import('../lib/logging/sanitize/credential-sanitization-core.mjs');
  console.error(sanitizeTerminalText(formatFatalError(error)));
  process.exit(1);
});
