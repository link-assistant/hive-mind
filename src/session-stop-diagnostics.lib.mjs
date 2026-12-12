/**
 * What an operator `/stop` really did to a working session (issue #4261, §9 and §12).
 *
 * `/stop` on a Docker task runs `$ --stop`, which is `docker stop`: SIGTERM, a
 * grace period (start-command uses 10 s), then SIGKILL. `solve` routes SIGTERM
 * into the same interrupt handler as CTRL+C, which auto-commits and pushes the
 * work. When that handler is still inside a slow `git commit` (a `lefthook` /
 * `husky` pre-commit hook) as the grace period runs out, SIGKILL ends it before
 * the commit or push lands — the edits then exist only inside the stopped
 * container. Nothing said so before; this module finds that in the log.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4261
 */

/** The line solve's interrupt handler always prints first. */
export const INTERRUPT_HANDLER_LINE = 'Session interrupted by user (CTRL+C)';

/** Lines that mean the interrupt-time auto-commit reached an end of its own. */
const AUTO_COMMIT_FINISHED = /\[interrupt\] \+\d+ms auto-commit: done|✅ Changes pushed successfully|⚠️ Warning: Could not (?:push|commit|stage) changes|Could not auto-commit changes on interrupt|✅ No uncommitted changes found/u;

/** Lines that mean the interrupt-time auto-commit started committing. */
const AUTO_COMMIT_STARTED = /💾 Auto-committing changes|\[interrupt\] \+\d+ms auto-commit: start/u;

/** `git status --porcelain` lines as solve echoes them. */
const PORCELAIN_LINE = /^ ?(?:[MADRCU?!]{1,2}|[MADRCU ][MADRCU]) \S/u;

/**
 * The first `lefthook … pre-commit`, `husky … pre-commit` or `pre-commit hook …`
 * text, scanned line by line (a `[^\n]*?` regex here backtracks polynomially).
 *
 * @param {string} text
 * @returns {string|null}
 */
function findPreCommitHookLine(text) {
  for (const line of text.split('\n')) {
    const runner = /lefthook|husky/iu.exec(line);
    if (runner) {
      const hookAt = line.slice(runner.index).search(/pre-commit/iu);
      if (hookAt !== -1) return line.slice(runner.index, runner.index + hookAt + 'pre-commit'.length).trim();
    }
    const plain = line.search(/pre-commit hook/iu);
    if (plain !== -1) return line.slice(plain).trim() || null;
  }
  return null;
}

/**
 * Find an interrupt-time auto-commit that never finished in the session log.
 *
 * @param {string|null} logText - The working-session log (or its tail)
 * @returns {{stage: 'commit'|'push', hook: string|null, files: number|null}|null}
 */
export function findInterruptedAutoCommit(logText) {
  const text = String(logText || '');
  const start = text.lastIndexOf(INTERRUPT_HANDLER_LINE);
  if (start < 0) return null;
  const tail = text.slice(start);
  if (!AUTO_COMMIT_STARTED.test(tail) || AUTO_COMMIT_FINISHED.test(tail)) return null;
  const hook = findPreCommitHookLine(tail);
  // The porcelain listing solve echoes between "Checking" and "Found uncommitted changes".
  const listing = /🔍 Checking for uncommitted changes\.\.\.\n([\s\S]*?)📝 Found uncommitted changes/u.exec(tail)?.[1] || '';
  const files = listing.split('\n').filter(line => PORCELAIN_LINE.test(line)).length;
  return { stage: /✅ Changes committed successfully/u.test(tail) ? 'push' : 'commit', hook, files: files > 0 ? files : null };
}

/**
 * One sentence describing the cut-off auto-commit, for Telegram and the PR.
 *
 * @param {{stage: string, hook: string|null, files: number|null}|null} cutOff
 * @returns {string|null}
 */
export function describeInterruptedAutoCommit(cutOff) {
  if (!cutOff) return null;
  const what = cutOff.files ? `${cutOff.files} changed file(s)` : 'the uncommitted changes';
  const where = cutOff.hook ? ` (it was still in \`${cutOff.hook}\`)` : '';
  if (cutOff.stage === 'push') return `the stop's grace period ran out while solve was pushing its interrupt-time auto-commit${where}: ${what} were committed in the container but NOT pushed to GitHub`;
  return `the stop's grace period ran out while solve was auto-committing${where}: ${what} were NOT committed or pushed and exist only inside the stopped container`;
}

/**
 * How `/stop` reached the process, worded for the isolation backend that ran it.
 *
 * @param {Object} [options]
 * @param {string|null} [options.isolationBackend]
 * @param {number|null} [options.exitCode]
 * @returns {string}
 */
export function describeStopSignals({ isolationBackend = null, exitCode = null } = {}) {
  if (isolationBackend === 'docker') {
    return exitCode === 137 ? '`docker stop` (via `$ --stop`) sent SIGTERM, then SIGKILL when its grace period ran out' : '`docker stop` (via `$ --stop`) sent SIGTERM';
  }
  return exitCode === 137 ? '`$ --stop` interrupted the process, which was then killed with SIGKILL' : '`$ --stop` interrupted the process';
}
