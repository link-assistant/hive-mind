/**
 * Pre-flight checks the hive runs before it starts monitoring.
 *
 * Extracted from src/cli/hive.mjs (issue #2175) so the entry point stays under the
 * 1350-line early-warning threshold that protects concurrent merges (#1593).
 * Behaviour is unchanged; the collaborators that used to be closure bindings in
 * hive.mjs are parameters, which also makes the sequence unit-testable
 * (see tests/hive-startup-checks-2175.test.mjs).
 */

import { formatReclaimableSpaceLines } from '../../resources/reclaimable-space.mjs';
import { resolveDockerImageReclaimMode } from '../../docker/image-reclaim.mjs';
import { EXIT_CODE_ROUTER_AUTH_VIOLATION, formatRouterAuthViolation } from '../../router/auth-guard.mjs';

/**
 * Run the startup checks, exiting through `safeExit` when one fails.
 *
 * @param {object} deps
 * @param {object} deps.argv parsed CLI arguments
 * @param {Function} deps.log
 * @param {Function} deps.safeExit
 * @param {Function} deps.ensureDiskSpaceForWorker
 * @param {Function} deps.checkSystem
 * @param {Function} deps.validateToolConnection
 * @param {Function} deps.validateClaudeConnection
 * @param {number} deps.EXIT_CODE_INSUFFICIENT_DISK_SPACE
 * @param {Function} [deps.formatReclaimable] renders the guard's reclaimable-space summary (#2187)
 * @returns {Promise<{skipped: boolean,stopped?:string}>}
 */
export async function runStartupChecks({ argv, log, safeExit, ensureDiskSpaceForWorker, checkSystem, validateToolConnection, validateClaudeConnection, EXIT_CODE_INSUFFICIENT_DISK_SPACE, formatReclaimable = formatReclaimableSpaceLines }) {
  if (argv.dryRun || argv.skipToolConnectionCheck || argv.toolConnectionCheck === false) {
    await log('⏩ Skipping system resource check (dry-run mode or skip-tool-connection-check enabled)', { verbose: true });
    await log('⏩ Skipping AI tool connection check (dry-run mode or skip-tool-connection-check enabled)', { verbose: true });
    return { skipped: true };
  }

  // Issue #2160: reclaim idle solver workspaces left behind by earlier runs before refusing to
  // start, and report an exhausted disk as the environment condition it is (exit 75) instead of
  // a generic error. `exitOnFailure` is deliberately not used: it calls process.exit(1)
  // directly, which skips the log-flushing safeExit path and printed no actionable reason.
  const startupRequiredDiskSpaceMB = argv.minDiskSpace || 10240;
  const startupDiskGuard = await ensureDiskSpaceForWorker({ requiredMB: startupRequiredDiskSpaceMB, dockerImageReclaimMode: resolveDockerImageReclaimMode(argv), log });
  if (!startupDiskGuard.ok) {
    await log(`❌ Insufficient disk space to start: ${startupDiskGuard.freeMB}MB available, ${startupRequiredDiskSpaceMB}MB required`, { level: 'error' });
    // Issue #2187: "free space on this host" is only actionable if the operator
    // is told where that space is — docker's reclaimable data, orphaned agent
    // snapshot stores, toolchain versions superseded by newer ones.
    for (const line of formatReclaimable(startupDiskGuard.reclaimable)) await log(line, { level: 'error' });
    await log('   Free space on this host, or run with --auto-cleanup so workspaces are removed after each task.', { level: 'error' });
    await safeExit(EXIT_CODE_INSUFFICIENT_DISK_SPACE, `Insufficient disk space (${startupDiskGuard.freeMB}MB available, ${startupRequiredDiskSpaceMB}MB required)`);
    // safeExit normally ends the process; returning keeps a stubbed or failing
    // exit from running the rest of the startup sequence anyway.
    return { skipped: false, stopped: 'insufficient_disk_space' };
  }

  const systemCheck = await checkSystem({ minDiskSpaceMB: startupRequiredDiskSpaceMB, minMemoryMB: 256 }, { log });
  if (!systemCheck.success) {
    await safeExit(1, 'System resource check failed');
    return { skipped: false, stopped: 'system_check_failed' };
  }

  // Validate the selected AI tool connection before starting monitoring with the same model that will be used
  let isToolConnected;
  try {
    isToolConnected = await validateToolConnection({ tool: argv.tool, model: argv.model, verbose: argv.verbose, useRouter: argv.useRouter === true, codexProvider: argv._codexProvider, validateClaudeConnection, log });
  } catch (error) {
    if (!error?.routerAuthViolation) throw error;
    await log(`❌ ${formatRouterAuthViolation(error.routerAuthViolation)}`, { level: 'error' });
    await safeExit(EXIT_CODE_ROUTER_AUTH_VIOLATION, 'Router authentication admission refused', { skipPreExit: true });
    return { skipped: false, stopped: 'router_auth_violation' };
  }
  if (!isToolConnected) {
    await log(`❌ Cannot start monitoring without ${argv.tool || 'claude'} connection`, { level: 'error' });
    await safeExit(1, 'Error occurred');
    return { skipped: false, stopped: 'connection_failed' };
  }

  return { skipped: false };
}
