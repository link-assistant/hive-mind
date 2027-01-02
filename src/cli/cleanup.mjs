#!/usr/bin/env node
/**
 * `hive-cleanup` — free disk space by removing stale hive-mind temporary
 * directories/files while preserving folders that belong to currently-running
 * (active) tasks, protected system paths and any work that is not yet pushed.
 *
 * This is the standalone command requested in issue #1848. It reproduces, in a
 * safe and automated way, the manual workflow the maintainer used to reclaim
 * space without restarting the server:
 *   - list temp entries (like `du -sh /tmp/*`),
 *   - figure out which clones belong to active solve tasks (by branch name, the
 *     same way solve.mjs derives branches), keeping those,
 *   - keep protected paths such as `/tmp/start-command/`,
 *   - delete the rest.
 *
 * Modes:
 *   --dry-run                     show kept + deleted lists, delete nothing
 *   --keep-active-tasks-folders   keep folders of running tasks (default: on)
 *   --force / -f                  skip the confirmation prompt
 *   --all                         also consider non-hive-mind temp entries
 *   --force-start-command         allow deleting /tmp/start-command
 *   --include-system              also consider system-owned temp entries
 *   --no-keep-dirty               allow deleting clones with unpushed changes
 *   --processes                   map claude/codex/etc. PIDs to task sessions
 *   --kill-orphaned-agents        signal orphaned terminal-session agents
 *   --docker-isolation[=<mode>]   cleanup task containers by session UUID
 *   --apt --journal --docker --npm   Ubuntu/system cleanup (opt-in)
 *   --system                      shorthand for --apt --journal --npm
 *   --sudo                        prefix package-manager commands with sudo
 *   --verbose / -v
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1848
 */

import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { isConfirmationYes, readConfirmationLine } from '../lib/cli/tasks/confirmation.mjs';
import { classifyEntries, summarize, formatBytes, describeReason, buildActiveMatchers, DEFAULT_PROTECTED_NAMES, formatEntryContext, formatTaskSummary, DEFAULT_DOCKER_ISOLATION_CLEANUP_MODE, describeDockerIsolationReason, formatDockerIsolationContainerSummary, normalizeDockerIsolationCleanupMode, planDockerIsolationCleanup, resolveCleanupLogPaths } from '../lib/cli/cleanup/index.mjs';
import { getTempRoot, listTempEntries, getPathSize, readFolderGitInfo, listProcessHeldPaths, getActiveTasks, listSessionTasks, removePath, runSystemCleanup, collectProcessDebugReport, signalOrphanedAgentTrees, listDockerIsolationContainers, removeDockerContainer } from '../lib/cli/cleanup/os.mjs';
import { formatProcessDebugReport } from '../lib/runtime/process-debug.mjs';
import { removeAgentSnapshotStore, classifyAgentSnapshotStores, describeAgentSnapshotReason, getAgentDataHome } from '../lib/agents/snapshot-store.mjs';
import { setupStdioLogInterceptor } from '../lib.mjs';
import { sanitizeCredentialText } from '../lib/logging/sanitize/credential-sanitization-core.mjs';

setupStdioLogInterceptor();

const args = process.argv.slice(2);

function hasFlag(...names) {
  return names.some(n => args.includes(n));
}

function getFlagValue(name) {
  const exact = args.indexOf(name);
  if (exact >= 0 && args[exact + 1] && !args[exact + 1].startsWith('-')) return args[exact + 1];
  const prefix = `${name}=`;
  const withEquals = args.find(arg => arg.startsWith(prefix));
  return withEquals ? withEquals.slice(prefix.length) : null;
}

function getFlagValues(name) {
  const values = [];
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name && args[i + 1] && !args[i + 1].startsWith('-')) values.push(args[i + 1]);
    else if (arg.startsWith(prefix)) values.push(arg.slice(prefix.length));
  }
  return values;
}

function parsePidList(values) {
  return values
    .flatMap(value => String(value || '').split(','))
    .map(value => Number(value.trim()))
    .filter(value => Number.isInteger(value) && value > 0);
}

function parseDockerIsolationMode() {
  if (hasFlag('--no-docker-isolation')) return 'none';
  const configured = getFlagValue('--docker-isolation') ?? process.env.HIVE_MIND_CLEANUP_DOCKER_ISOLATION ?? process.env.HIVE_CLEANUP_DOCKER_ISOLATION ?? DEFAULT_DOCKER_ISOLATION_CLEANUP_MODE;
  try {
    return normalizeDockerIsolationCleanupMode(configured);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Early --version / --help handling (no heavy imports).
// ---------------------------------------------------------------------------
if (hasFlag('--version')) {
  const { getVersion } = await import('../lib/version/index.mjs');
  try {
    console.log(await getVersion());
  } catch {
    console.error('Error: Unable to determine version');
    process.exit(1);
  }
  process.exit(0);
}

if (hasFlag('--help', '-h')) {
  console.log(`Usage: hive-cleanup [options]

Free disk space by removing stale hive-mind temporary directories/files while
keeping folders that belong to active tasks and protected system paths.

Options:
  --sqlite [--apply] [--all | ID ...]  Inspect Codex forks or reconcile only verified unused mounts
  --dry-run, -n               Show what would be kept and deleted, delete nothing
  --keep-active-tasks-folders Keep folders of currently-running tasks [default: on]
  --no-keep-active-tasks-folders
                              Disable active-task detection (only protected paths kept)
  --force, -f                 Delete without the interactive confirmation prompt
  --all                       Also consider non-hive-mind temp entries for deletion
  --include-system            Also consider system-owned temp entries (.X11-unix, …)
  --force-start-command       Allow deleting /tmp/start-command (kept by default)
  --no-keep-dirty             Allow deleting clones with uncommitted/unpushed changes
  --no-sessions               Do not query '$ --status' for active sessions
  --no-resolve-branches       Do not resolve PR head branches via gh

Process diagnostics:
  --processes, --debug-processes
                              Map claude/codex/gemini/qwen/opencode PIDs to
                              hive-mind task sessions and workspaces
  --pid <pid[,pid...]>        Include specific non-agent PIDs in the report
  --kill-orphaned-agents      Signal orphaned agent processes whose task
                              session has already reached a terminal status
                              (dry-run unless --force is also set)
  --signal <name>             Signal for --kill-orphaned-agents [SIGTERM]

System / Ubuntu cleanup (opt-in):
  --apt                       apt-get clean / autoclean / autoremove
  --journal                   journalctl --vacuum-time=2weeks
  --docker                    docker system prune -f (host-wide Docker cleanup)
  --npm                       npm cache clean --force
  --system                    Shorthand for --apt --journal --npm
  --sudo                      Prefix package-manager commands with sudo

Agent state cleanup:
  --no-agent-snapshots        Do not reclaim orphaned @link-assistant/agent
                              snapshot stores under
                              $XDG_DATA_HOME/link-assistant-agent/snapshot/

Docker isolation cleanup:
  --docker-isolation[=<mode>] Clean task containers named by session UUID
                              [default: ${DEFAULT_DOCKER_ISOLATION_CLEANUP_MODE}]
                              modes: succeeded, all, none
  --no-docker-isolation       Disable Docker-isolation task container cleanup

  --verbose, -v               Verbose logging
  --version                   Show version number
  --help, -h                  Show this help
`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Options.
// ---------------------------------------------------------------------------
const options = {
  dryRun: hasFlag('--dry-run', '-n'),
  keepActiveTasks: !hasFlag('--no-keep-active-tasks-folders'),
  force: hasFlag('--force', '-f'),
  includeAll: hasFlag('--all'),
  includeSystem: hasFlag('--include-system'),
  forceStartCommand: hasFlag('--force-start-command'),
  keepDirty: !hasFlag('--no-keep-dirty'),
  useSessions: !hasFlag('--no-sessions'),
  resolveBranches: !hasFlag('--no-resolve-branches'),
  debugProcesses: hasFlag('--processes', '--debug-processes'),
  killOrphanedAgents: hasFlag('--kill-orphaned-agents'),
  targetPids: parsePidList(getFlagValues('--pid')),
  signal: getFlagValue('--signal') || 'SIGTERM',
  verbose: hasFlag('--verbose', '-v'),
  apt: hasFlag('--apt', '--system'),
  journal: hasFlag('--journal', '--system'),
  docker: hasFlag('--docker'),
  dockerIsolationMode: parseDockerIsolationMode(),
  agentSnapshots: !hasFlag('--no-agent-snapshots'),
  npm: hasFlag('--npm', '--system'),
  sudo: hasFlag('--sudo'),
};
if (options.targetPids.length > 0) options.debugProcesses = true;

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const scriptDir = path.dirname(process.argv[1]);
const logTargets = resolveCleanupLogPaths({
  homeDir: os.homedir(),
  tmpDir: os.tmpdir(),
  env: process.env,
  timestamp,
});
let activeLogFile = logTargets.primaryPath;
let preparedPrimaryLogDir = false;

async function writeCleanupLogLine(entry) {
  try {
    if (!preparedPrimaryLogDir && activeLogFile === logTargets.primaryPath) {
      await fsp.mkdir(logTargets.primaryDir, { recursive: true, mode: 0o700 });
      preparedPrimaryLogDir = true;
    }
    await fsp.appendFile(activeLogFile, entry, { mode: 0o600 });
    await fsp.chmod(activeLogFile, 0o600);
  } catch {
    if (activeLogFile !== logTargets.fallbackPath) {
      activeLogFile = logTargets.fallbackPath;
      await fsp
        .appendFile(activeLogFile, entry, { mode: 0o600 })
        .then(() => fsp.chmod(activeLogFile, 0o600))
        .catch(() => {});
    }
  }
}

async function log(message, { level = 'info' } = {}) {
  const sanitizedMessage = sanitizeCredentialText(message);
  await writeCleanupLogLine(`[${new Date().toISOString()}] [${level.toUpperCase()}] ${sanitizedMessage}\n`);
  if (level === 'error') console.error(sanitizedMessage);
  else if (level === 'warn' || level === 'warning') console.warn(sanitizedMessage);
  else console.log(sanitizedMessage);
}

function vlog(message) {
  if (options.verbose) return log(message);
  return writeCleanupLogLine(`[${new Date().toISOString()}] [DEBUG] ${sanitizeCredentialText(message)}\n`);
}

/**
 * Compute the set of absolute top-level tmp entries that the cleanup process
 * itself depends on, so we never delete our own running clone.
 */
function computeSelfPaths(tempRoot) {
  const selfPaths = new Set();
  const normalizedRoot = tempRoot.endsWith(path.sep) ? tempRoot : tempRoot + path.sep;
  const add = candidate => {
    if (candidate && (candidate === tempRoot || candidate.startsWith(normalizedRoot))) {
      const first = candidate.slice(normalizedRoot.length).split(path.sep)[0];
      if (first) selfPaths.add(path.join(tempRoot, first));
    }
  };
  add(process.cwd());
  add(path.resolve(scriptDir));
  add(path.resolve(process.argv[1] || ''));
  return selfPaths;
}

async function main() {
  if (hasFlag('--sqlite')) {
    const { reconcile } = await import('../codex-state/reconcile.mjs');
    const result = await reconcile(args.filter(arg => arg !== '--sqlite'));
    console.log(JSON.stringify(result));
    if (hasFlag('--apply') && !result.applied) process.exitCode = 1;
    return;
  }
  if (options.dryRun) {
    const { settlementHealth } = await import('../codex-state/settlement.mjs');
    const status = await settlementHealth();
    if (status.unavailable || status.forks.length) await log('Codex storage (inspect with --sqlite --dry-run) ' + JSON.stringify(status));
  }
  await writeCleanupLogLine(`# Cleanup Log - ${new Date().toISOString()}\n\n`);

  const tempRoot = getTempRoot();
  await log('🧹 hive-mind cleanup');
  await log('====================\n');
  await log(`📂 Temp root: ${tempRoot}`);
  if (options.dryRun) await log('📝 DRY RUN — nothing will be deleted\n');
  else if (options.force) await log('⚠️  FORCE — deleting without confirmation\n');

  if (options.debugProcesses || options.killOrphanedAgents) {
    const report = await collectProcessDebugReport({ useSessions: options.useSessions, targetPids: options.targetPids });
    await log('');
    await log(formatProcessDebugReport(report));

    if (options.killOrphanedAgents) {
      if (report.orphans.length === 0) {
        await log('\n✅ No orphaned terminal-session agent processes found.');
      } else if (options.dryRun || !options.force) {
        await log(`\n📝 Dry run: would send ${options.signal} to orphaned agent roots: ${report.orphans.map(item => item.pid).join(', ')}`);
        await log('Re-run with --force to signal these process trees.');
      } else {
        await log(`\n🧯 Sending ${options.signal} to orphaned agent process trees...`);
        const killed = signalOrphanedAgentTrees(report, { signal: options.signal, currentPid: process.pid });
        let ok = 0;
        let failed = 0;
        for (const tree of killed) {
          const pids = tree.results.map(result => `${result.pid}${result.ok ? '' : ' (failed: ' + result.error + ')'}`).join(', ') || '(none)';
          await log(`   root ${tree.rootPid}: ${pids}`);
          ok += tree.results.filter(result => result.ok).length;
          failed += tree.results.filter(result => !result.ok).length;
        }
        if (failed) process.exitCode = 1;
        await log(`\n${failed ? '⚠️' : '✅'} Signalled ${ok} processes${failed ? `, ${failed} failed` : ''}.`);
      }
    }

    await log(`\n📁 Log file: ${activeLogFile}`);
    return;
  }

  // 1. Enumerate candidate entries.
  const entries = listTempEntries(tempRoot);
  await log(`🔍 Found ${entries.length} entries under ${tempRoot}`);

  // 2. Gather signals for active-task detection.
  const reportIncomplete = () => log('⚠️  Cannot verify running processes. Keeping temporary entries.', { level: 'warn' });
  const heldPaths = await listProcessHeldPaths(tempRoot, entries, reportIncomplete);
  await vlog(`Process-held paths: ${[...heldPaths].join(', ') || '(none)'}`);

  // Enumerate every start-command session once (active AND finished) so we can
  // both detect active tasks and annotate finished folders with the PR/session
  // they belonged to. Reused as the source for getActiveTasks to avoid a second
  // `$ --list` call.
  let sessionTasks = [];
  let sessionMatchers = [];
  if (options.useSessions) {
    sessionTasks = await listSessionTasks({ verbose: options.verbose, resolveBranches: options.resolveBranches });
    sessionMatchers = buildActiveMatchers(sessionTasks);
    await vlog(`Known sessions (active + finished): ${sessionTasks.length}`);
  }

  let matchers = [];
  if (options.keepActiveTasks) {
    const activeTasks = await getActiveTasks({ useSessions: options.useSessions, resolveBranches: options.resolveBranches, sessionTasks });
    matchers = buildActiveMatchers(activeTasks);
    if (activeTasks.length > 0) {
      await log(`🏃 Active tasks detected: ${activeTasks.length}`);
      for (const task of activeTasks) {
        await log(`   • ${formatTaskSummary(task)}`);
      }
    } else {
      await log('🏃 No active tasks detected from running processes/sessions');
    }
  } else {
    await log('⚠️  Active-task detection disabled (--no-keep-active-tasks-folders)');
  }

  // 3. Read git info for directory entries (used by branch / dirty matching).
  const gitInfoByPath = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const info = await readFolderGitInfo(entry.path);
    if (info) gitInfoByPath.set(entry.path, info);
  }

  const selfPaths = computeSelfPaths(tempRoot);
  await vlog(`Self paths: ${[...selfPaths].join(', ') || '(none)'}`);

  // 4. Classify.
  const ctx = {
    protectedNames: DEFAULT_PROTECTED_NAMES,
    forceStartCommand: options.forceStartCommand,
    includeSystem: options.includeSystem,
    includeAll: options.includeAll,
    keepDirty: options.keepDirty,
    selfPaths,
    heldPaths,
    matchers,
    sessionMatchers,
    gitInfoByPath,
  };
  const classified = classifyEntries(entries, ctx);

  // 5. Compute sizes (only for what we report, to keep it reasonably fast).
  for (const item of [...classified.keep, ...classified.remove]) {
    item.size = await getPathSize(item.path);
  }
  const totals = summarize(classified);

  // 6. Report.
  await log('\n🟢 KEPT folders/files:');
  if (classified.keep.length === 0) await log('   (none)');
  for (const item of classified.keep.sort((a, b) => (b.size || 0) - (a.size || 0))) {
    await log(`   ${formatBytes(item.size).padStart(7)}  ${item.path}  — ${describeReason(item.reason)}${formatEntryContext(item)}`);
  }

  await log(`\n🗑️  ${options.dryRun ? 'WOULD DELETE' : 'TO DELETE'} folders/files:`);
  if (classified.remove.length === 0) await log('   (none)');
  for (const item of classified.remove.sort((a, b) => (b.size || 0) - (a.size || 0))) {
    await log(`   ${formatBytes(item.size).padStart(7)}  ${item.path}  — ${describeReason(item.reason)}${formatEntryContext(item)}`);
  }

  let dockerIsolationPlan = { keep: [], remove: [], mode: options.dockerIsolationMode };
  if (options.dockerIsolationMode === 'none') {
    await log('\n🐳 Docker isolation containers: disabled (--docker-isolation=none)');
  } else {
    if (options.dockerIsolationMode === 'succeeded') await log('Only successful tasks are selected. Preview failed tasks with --dry-run --docker-isolation=all. For reported retained tasks use hive-manager tasks cleanup UUID --reported.');
    const dockerIsolationContainers = await listDockerIsolationContainers();
    dockerIsolationPlan = planDockerIsolationCleanup({
      containers: dockerIsolationContainers,
      sessionTasks,
      mode: options.dockerIsolationMode,
    });

    await log(`\n🐳 Docker isolation containers (${dockerIsolationPlan.mode}):`);
    if (dockerIsolationPlan.keep.length === 0 && dockerIsolationPlan.remove.length === 0) {
      await log('   (none detected)');
    } else {
      await log('   KEPT:');
      if (dockerIsolationPlan.keep.length === 0) await log('      (none)');
      for (const item of dockerIsolationPlan.keep) {
        await log(`      ${formatDockerIsolationContainerSummary(item)} — ${describeDockerIsolationReason(item.reason)}`);
      }

      await log(`   ${options.dryRun ? 'WOULD REMOVE' : 'TO REMOVE'}:`);
      if (dockerIsolationPlan.remove.length === 0) await log('      (none)');
      for (const item of dockerIsolationPlan.remove) {
        await log(`      ${formatDockerIsolationContainerSummary(item)} — ${describeDockerIsolationReason(item.reason)}`);
      }
    }
  }

  // Issue #2186: agent's snapshot stores live in the home directory, outside the
  // tmp root everything above scans, and each one is a full copy of a
  // repository. A store is only listed for removal when the worktree its project
  // record points at is gone, so this can never disturb a live checkout.
  let agentSnapshotPlan = { orphaned: [], keep: [] };
  if (!options.agentSnapshots) {
    await log('\n🗄️  Agent snapshot stores: disabled (--no-agent-snapshots)');
  } else {
    const agentDataHome = getAgentDataHome();
    agentSnapshotPlan = await classifyAgentSnapshotStores({ dataHome: agentDataHome });
    for (const item of [...agentSnapshotPlan.keep, ...agentSnapshotPlan.orphaned]) item.size = await getPathSize(item.path);
    const orphanBytes = agentSnapshotPlan.orphaned.reduce((total, item) => total + (item.size || 0), 0);
    await log(`\n🗄️  Agent snapshot stores (${path.join(agentDataHome, 'snapshot')}):`);
    if (agentSnapshotPlan.incomplete) await log('   ⚠️  Agent snapshot inventory incomplete.', { level: 'warn' });
    if (!agentSnapshotPlan.incomplete && agentSnapshotPlan.keep.length === 0 && agentSnapshotPlan.orphaned.length === 0) {
      await log('   (none)');
    } else {
      await log('   KEPT:');
      if (agentSnapshotPlan.keep.length === 0) await log('      (none)');
      for (const item of agentSnapshotPlan.keep.sort((a, b) => (b.size || 0) - (a.size || 0))) {
        await log(`      ${formatBytes(item.size).padStart(7)}  ${item.path}  — ${describeAgentSnapshotReason(item.reason)}${item.worktree ? ` (${item.worktree})` : ''}`);
      }
      await log(`   ${options.dryRun ? 'WOULD REMOVE' : 'TO REMOVE'} (${formatBytes(orphanBytes)}):`);
      if (agentSnapshotPlan.orphaned.length === 0) await log('      (none)');
      for (const item of agentSnapshotPlan.orphaned.sort((a, b) => (b.size || 0) - (a.size || 0))) {
        await log(`      ${formatBytes(item.size).padStart(7)}  ${item.path}  — ${describeAgentSnapshotReason(item.reason)}${item.worktree ? ` (${item.worktree})` : ''}`);
      }
    }
  }

  await log(`\n📊 Summary: keep ${totals.keepCount} (${formatBytes(totals.keepBytes)}), remove ${totals.removeCount} (${formatBytes(totals.removeBytes)}), docker keep ${dockerIsolationPlan.keep.length}, docker remove ${dockerIsolationPlan.remove.length}, agent snapshots remove ${agentSnapshotPlan.orphaned.length}`);

  // 7. Execute deletion (unless dry-run).
  const hasTempRemovals = classified.remove.length > 0;
  const hasDockerRemovals = dockerIsolationPlan.remove.length > 0;
  const hasAgentSnapshotRemovals = agentSnapshotPlan.orphaned.length > 0;
  if (options.dryRun) {
    await log('\n✅ Dry run complete. Re-run without --dry-run to delete.');
  } else if (!hasTempRemovals && !hasDockerRemovals && !hasAgentSnapshotRemovals) {
    await log('\n✅ Nothing to delete.');
  } else {
    if (!options.force) {
      console.log(`\n⚠️  This will permanently delete ${classified.remove.length} entries (${formatBytes(totals.removeBytes)}), ${agentSnapshotPlan.orphaned.length} orphaned agent snapshot stores and remove ${dockerIsolationPlan.remove.length} Docker isolation containers.`);
      console.log('Type "yes" to confirm, or Ctrl+C to cancel:');
      let answer;
      try {
        answer = await readConfirmationLine({ prompt: '> ' });
      } catch {
        await log('\n❌ Cancelled');
        return;
      }
      if (!isConfirmationYes(answer)) {
        await log('\n❌ Cancelled');
        return;
      }
    }

    if (hasTempRemovals) {
      await log('\n🗑️  Deleting...');
      let deleted = 0;
      let failed = 0;
      const nowHeld = await listProcessHeldPaths(tempRoot, classified.remove, reportIncomplete);
      for (const item of classified.remove) {
        const ok = !nowHeld.has(item.path) && (await removePath(item.path, { expected: item.identity, keepDirty: options.keepDirty, requireCheckout: Boolean(item.gitInfo) }));
        if (ok) {
          deleted++;
          await vlog(`   removed ${item.path}`);
        } else {
          failed++;
          await log(`   ⚠️  failed to remove ${item.path}`, { level: 'warn' });
        }
      }
      await log(`\n✅ Deleted ${deleted} entries${failed ? `, ${failed} failed` : ''}.`);
    }

    if (hasAgentSnapshotRemovals) {
      await log('\n🗄️  Removing orphaned agent snapshot stores...');
      let deleted = 0;
      let failed = 0;
      for (const item of agentSnapshotPlan.orphaned) {
        const ok = await removeAgentSnapshotStore(item).catch(async error => {
          await vlog('   Snapshot removal error: ' + (error.code || error.name));
          return false;
        });
        if (ok) {
          deleted++;
          await vlog(`   removed ${item.path}`);
        } else {
          failed++;
          await log(`   ⚠️  failed to remove ${item.path}`, { level: 'warn' });
        }
      }
      await log(`\n✅ Deleted ${deleted} orphaned agent snapshot stores${failed ? `, ${failed} failed` : ''}.`);
    }

    if (hasDockerRemovals) {
      await log('\n🐳 Removing Docker isolation containers...');
      let removed = 0;
      let failed = 0;
      for (const item of dockerIsolationPlan.remove) {
        const ok = await removeDockerContainer(item);
        if (ok) {
          removed++;
          await log(`   ✓ ${item.command}`);
        } else {
          failed++;
          await log(`   ⚠️  Removal unconfirmed for ${item.name}. Check retention, identity and changes before cleanup.`, { level: 'warn' });
        }
      }
      await log(`\n✅ Removed ${removed} Docker isolation containers${failed ? `, ${failed} failed` : ''}.`);
    }
  }

  // 8. System / Ubuntu cleanup (opt-in).
  if (options.apt || options.journal || options.docker || options.npm) {
    await log(options.dryRun ? '\n🧴 System cleanup (dry-run, estimated reclaim):' : '\n🧴 System cleanup:');
    await runSystemCleanup({
      apt: options.apt,
      journal: options.journal,
      docker: options.docker,
      npm: options.npm,
      dryRun: options.dryRun,
      useSudo: options.sudo,
      logFn: msg => log(msg),
    });
  }

  await log(`\n📁 Log file: ${activeLogFile}`);
}

main().catch(async error => {
  // Issue #2092: keep the cause chain so use-m load failures stay diagnosable.
  const { formatFatalError } = await import('../lib/runtime/errors/error-formatting.mjs');
  await log(formatFatalError(error), { level: 'error' });
  process.exit(1);
});
