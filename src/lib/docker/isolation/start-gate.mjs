import { startupCode, startupSyscall } from '../../cli/tasks/launch-failure.mjs';
import { performance } from 'node:perf_hooks';
import { shellQuote } from '../../runtime/shell-command.mjs';
import { CONTAINER_LEGACY_GIT_CONFIG } from './git-config.mjs';

// Docker-only start gate used to capture the container writable-layer baseline before the task command begins cloning or generating files. The standalone helper keeps its legacy timeout fallback. Docker launches require an explicit release because a timeout could otherwise start user code after limit enforcement and container cleanup both failed.
const DOCKER_START_GATE_WAIT_TENTHS = 3000;
export function buildDockerStartGatePath(sessionId) {
  return sessionId ? `/tmp/hive-mind-disk-baseline-${sessionId}` : null;
}
export function buildDockerStartGatedCommand(taskCommand, sessionId, { failClosed = false, globalGitConfig = null } = {}) {
  const gitStartup = globalGitConfig ? `rm -f -- ${shellQuote(CONTAINER_LEGACY_GIT_CONFIG)} && (test -e ${shellQuote(globalGitConfig)} || (umask 077 && touch ${shellQuote(globalGitConfig)})) && ` : '';
  const launch = `${gitStartup}exec ${taskCommand}`;
  const gatePath = buildDockerStartGatePath(sessionId);
  if (!gatePath) return launch;
  const requireGate = failClosed ? '[ -e "$gate" ] || exit 124; ' : '';
  return `gate=${shellQuote(gatePath)}; trap 'exit 143' TERM HUP; trap 'exit 130' INT; i=0; while [ ! -e "$gate" ] && [ "$i" -lt ${DOCKER_START_GATE_WAIT_TENTHS} ]; do i=$((i+1)); sleep 0.1; done; ${requireGate}rm -f "$gate"; ${launch}`;
}

// The parent starts its clock before detached launch. Reserve the final
// 30 seconds for release/cleanup. Never retry an ambiguous release.
export function startupClock({ now = () => performance.now(), trace = () => {} } = {}) {
  const start = now();
  let last = start;
  return stage => {
    const at = now();
    trace({ stage, elapsedMs: Math.round(at - start), durationMs: Math.round(at - last) });
    last = at;
    return at - start >= DOCKER_START_GATE_WAIT_TENTHS * 100 - 30000;
  };
}

// Node keeps SQLite's primary result in the low byte of the extended code.
// BUSY and LOCKED indicate contention. A damaged or full store needs repair.
const sqliteCodes = { 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 8: 'SQLITE_READONLY', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT', 13: 'SQLITE_FULL', 14: 'SQLITE_CANTOPEN', 26: 'SQLITE_NOTADB' };

export function preparationFailure(stage, error, reconciled) {
  const cleaned = Boolean(reconciled && !error?.cleanupFailed);
  const code = error?.name === 'AbortError' ? 'ETIMEDOUT' : error?.cause?.code || error?.code;
  const sqlite = stage === 'sqlite-fork' && error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) && error.errcode > 0 ? sqliteCodes[error.errcode & 255] : undefined;
  const safe = sqlite ?? startupCode(code);
  // A link can become a regular file between lstat and readlink during login.
  // Re-run full validation. Never retry a generic EINVAL or an unsafe target.
  const changedLink = stage === 'operator-auth' && error?.syscall === 'readlink' && safe === 'EINVAL';
  const retryable = cleaned && (changedLink || ['EAGAIN', 'EBUSY', 'EIO', 'ESTALE', 'ETIMEDOUT', 'SQLITE_BUSY', 'SQLITE_LOCKED'].includes(safe));
  const syscall = startupSyscall(error?.cause?.syscall ?? error?.syscall);
  return { stage, code: safe, retryable, cleanup: cleaned ? 'verified' : 'unconfirmed', ...(syscall && { syscall }) };
}

// Exit 124 confirms the unreleased wrapper timed out. It cannot turn a
// permanent configuration error into a transient failure.
export function gatedFailure({ stage, error }, wrapperExit, cleaned) {
  const prior = preparationFailure(stage, error, cleaned);
  if (wrapperExit !== 124 || stage === 'gate') return prior;
  const gate = preparationFailure('gate', { code: 'ETIMEDOUT' }, cleaned);
  const wrapperGone = (stage === 'readiness' && !error?.code) || /^DOCKER_EXIT_\d+$/.test(prior.code);
  return { ...gate, retryable: gate.retryable && (prior.retryable || wrapperGone), prior };
}
