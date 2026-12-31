#!/usr/bin/env node

/**
 * Say why a child process ended (issue #2135).
 *
 * The session captured for that issue ended with the solve child aborting on a
 * V8 heap limit:
 *
 *   FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory
 *
 * `node` answers that by calling `abort()`, so the child is terminated by a
 * signal and `child.on('close')` reports `code === null`. Every spawner in this
 * repository interpolated that `code` straight into its message and produced
 *
 *   ❌ Error: solve exited with code null
 *
 * which says nothing about memory, and the wrapper's own exit code 1 was all
 * that reached the Telegram notification ("Work session failed (exit code:
 * 1)"). The signal was known at that moment and simply thrown away.
 *
 * @module child-exit
 */

/**
 * What a signal says about how the child died.
 *
 * SIGABRT is the one that matters here: `node` aborts on a fatal V8 error, and
 * "reached heap limit" is by far the most common of those in this codebase.
 * SIGKILL is the other memory ending - the kernel's OOM killer, or a container
 * runtime enforcing a memory limit, neither of which lets the process print
 * anything at all.
 */
const SIGNAL_EXPLANATIONS = new Map([
  ['SIGABRT', 'the process aborted - for Node.js this is usually a fatal V8 error such as "Reached heap limit Allocation failed - JavaScript heap out of memory"; look for "FATAL ERROR" above'],
  ['SIGKILL', 'the cause is unknown. Check operator stops, timeout escalation and kernel or container out-of-memory records'],
  ['SIGTERM', 'the process was asked to terminate - usually a timeout, a container stop, or another process shutting it down'],
  ['SIGINT', 'the process was interrupted (Ctrl+C)'],
  ['SIGSEGV', 'the process crashed with a segmentation fault'],
]);

/**
 * Describe how a spawned child ended, in a sentence a log reader can act on.
 *
 * @param {object} params
 * @param {string} params.command - what was spawned, as the reader knows it (e.g. `solve`).
 * @param {number|null} [params.code] - the exit code from `close`/`exit`, null when signalled.
 * @param {string|null} [params.signal] - the signal name from `close`/`exit`, when there is one.
 * @returns {string} A description ending without punctuation, ready to be used
 *   as an `Error` message or logged as-is.
 */
export const describeChildExit = ({ command, code = null, signal = null }) => {
  if (signal) {
    const explanation = SIGNAL_EXPLANATIONS.get(signal);
    return explanation ? `${command} was terminated by signal ${signal}: ${explanation}` : `${command} was terminated by signal ${signal}`;
  }
  if (code === null || code === undefined) {
    // No code and no signal: rare, but "code null" on its own is exactly the
    // uninformative message this module exists to replace.
    return `${command} exited without a status code, so it did not finish normally (no signal was reported either)`;
  }
  return `${command} exited with code ${code}`;
};

/**
 * True when the ending looks like the child ran out of memory.
 *
 * A hint for deciding whether to inspect memory evidence. The signal
 * alone cannot identify a victim or confirm memory exhaustion.
 *
 * @param {object} params
 * @param {number|null} [params.code]
 * @param {string|null} [params.signal]
 * @returns {boolean}
 */
export const isLikelyOutOfMemoryExit = ({ code = null, signal = null }) => signal === 'SIGABRT' || signal === 'SIGKILL' || (signal === null && code === 134);

/**
 * Fatal lines a runtime prints when it exhausts its *own* heap.
 *
 * Issue #2189: a session died of `FATAL ERROR: Reached heap limit Allocation
 * failed - JavaScript heap out of memory` and was reported to the user as a
 * "forced kill … memory (10.3 GB of 11.7 GB RAM available)". Both statements
 * were individually true: V8 stopped at its own ~2 GB old-space cap long before
 * the machine or the container cgroup felt any pressure, so `docker inspect`
 * said `OOMKilled=false` and `/sys/fs/cgroup/memory.events` said `oom_kill=0`.
 * Nothing outside the process can observe a runtime self-abort — the only
 * evidence is the text the runtime printed on its way out, which was sitting in
 * the log the diagnostics were already reading.
 *
 * The patterns are deliberately specific (a bare "out of memory" also appears in
 * Hive Mind's own diagnostic wording, which ends up in the same logs). Hive Mind
 * spawns more than Node, so the other runtimes it drives are covered too.
 */
export const FATAL_MEMORY_PATTERNS = [
  { id: 'v8-heap-limit', runtime: 'Node.js/V8', pattern: /FATAL ERROR:[^\n]*Reached heap limit/ },
  { id: 'v8-ineffective-mark-compacts', runtime: 'Node.js/V8', pattern: /FATAL ERROR:[^\n]*Ineffective mark-compacts near heap limit/ },
  { id: 'v8-heap-out-of-memory', runtime: 'Node.js/V8', pattern: /JavaScript heap out of memory/ },
  { id: 'v8-last-few-gcs', runtime: 'Node.js/V8', pattern: /<--- Last few GCs --->/ },
  { id: 'v8-array-buffer-allocation', runtime: 'Node.js/V8', pattern: /Array buffer allocation failed/ },
  { id: 'rust-allocation-failed', runtime: 'Rust', pattern: /memory allocation of \d+ bytes failed/ },
  { id: 'go-runtime-out-of-memory', runtime: 'Go', pattern: /fatal error: runtime: out of memory/ },
  { id: 'cpp-bad-alloc', runtime: 'C/C++', pattern: /std::bad_alloc/ },
];

// Only solve's own complete lines count. Tool output and quoted historical
// comments in stream-json must never become control signals.
export const stripSessionLogPrefix = line =>
  line
    .trim()
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, '')
    .replace(/^(?:\[(?:\d{4}-\d\d-\d\d[^\]]*|INFO|WARN(?:ING)?|ERROR)\]\s*)+/i, '');

// Older launchers may forward the entire matched command as the reason
// for memoryExhausted, complete with Docker and solve log prefixes.
export function isQuotedMemoryReason(reason) {
  return typeof reason === 'string' && /^(?:\[STDOUT\]|(?:\[STDERR\]\s*)?[{"])/i.test(stripSessionLogPrefix(reason));
}

// Older start-command releases derived a terminal reason by scanning the
// whole log, including nested tool output. Keep the hint separate from the
// exit, without losing the actual cgroup samples or a non-memory stop.
export function normalizeLauncherEvidence(record) {
  if (!record || (!isQuotedMemoryReason(record.memoryExhaustedReason) && record.exitCode !== 0)) return record;
  const memory = /^(?:memory-exhaustion\b|out-of-memory$)/i.test(record.exitReason || '');
  if (!memory && !record.memoryExhausted) return record;
  const result = { ...record, launcherMemoryHint: isQuotedMemoryReason(record.memoryExhaustedReason) ? 'quoted-output' : 'successful-exit' };
  if (memory) result.exitReason = null;
  delete result.memoryExhausted;
  delete result.memoryExhaustedReason;
  return result;
}

export function readExitMarkers(text) {
  let interrupt = null,
    child = null,
    firstOom = null,
    autoCommit = null,
    logUpload = null;
  for (const raw of String(text || '').split('\n')) {
    if (raw.length > 2048) continue;
    const line = stripSessionLogPrefix(raw);
    if (/^(?:⚠️?\s*)?Session interrupted (?:by user \(CTRL\+C\)|\((?:SIGINT|SIGTERM|interrupt signal)\))$/.test(line)) interrupt = line;
    const step = /^\[interrupt\] \+\d+ms (auto-commit|log-upload): (start|done)$/.exec(line);
    if (step?.[1] === 'auto-commit') autoCommit = step[2];
    if (step?.[1] === 'log-upload') logUpload = step[2];
    if (/^📎 Uploading (?:interrupted session logs to Pull Request|log using gh-upload-log)\.\.\.$/.test(line)) logUpload = 'start';
    if (/^(?:📎 (?:Failure|Finished-with-errors|Usage-limit execution)|✅ Solution draft) log uploaded to /.test(line)) logUpload = 'done';
    const exit = /^(?:❌\s*)?(Claude|Codex|Gemini|OpenCode|Qwen Code|Agent) (?:exited|command failed) with exit code (\d{1,3})\b/i.exec(line);
    if (exit) child = { tool: exit[1], code: Number(exit[2]) };
    const watcher = /^Reason: .*cgroup OOM kill first observed at ([\dT:.Z-]+)$/.exec(line);
    if (watcher) firstOom = watcher[1];
  }
  return { interrupt, child, firstOom, autoCommit, logUpload };
}

/**
 * Find the latest runtime self-abort marker in a piece of log text.
 *
 * Callers must only treat a hit as a cause when the process actually ended
 * abnormally — the marker upgrades an existing kill to "out of memory", it never
 * invents one, so an unrelated log that merely quotes the string cannot turn a
 * healthy run into a reported crash.
 *
 * @param {string|null} text - Log text (a tail is enough; the marker is printed last)
 * @returns {{id: string, runtime: string, line: string}|null}
 */
export const findFatalMemoryMarker = text => {
  if (!text || typeof text !== 'string') return null;
  // A bounded excerpt may begin halfway through a quoted command.
  const start = Math.max(0, text.length - 512 * 1024);
  const lines = text.slice(start).split('\n');
  const first = start && text[start - 1] !== '\n' ? 1 : 0;
  for (let i = lines.length - 1; i >= first; i--) {
    const line = stripSessionLogPrefix(lines[i]).replace(/^\[STDERR\]\s*/i, '');
    // A JSON stream record can quote an entire prior crash, including escaped newlines.
    if (!/^(?:FATAL ERROR:|JavaScript heap out of memory|<--- Last few GCs --->|Array buffer allocation failed|memory allocation of |fatal error: runtime:|(?:terminate called .*|what\(\):\s*)?std::bad_alloc)/.test(line)) continue;
    for (const { id, runtime, pattern } of FATAL_MEMORY_PATTERNS) {
      const match = pattern.exec(line);
      if (match) return { id, runtime, line: match[0].length > 300 ? match[0].slice(-300) : line.slice(0, 300) };
    }
  }
  return null;
};

/**
 * Wire `close`/`error` handlers that never lose a signal.
 *
 * The exit code handed to `onExit` is 1 for a signalled child: `code || 0`
 * turned the `null` of a signalled exit into a success, so a worker killed by
 * the OOM killer looked like a worker that finished its issue.
 *
 * @param {object} params
 * @param {import('node:child_process').ChildProcess} params.child
 * @param {string} params.command - what was spawned, as the log reader knows it.
 * @param {string} params.label - prefix for the exit line (e.g. `   [solve worker-1]`).
 * @param {string} [params.errorLabel] - prefix for the spawn-failure line; defaults to `label`.
 * @param {Function} params.log - async logger, `(message, options) => Promise`.
 * @param {Function} [params.onLogError] - called as `(error, operation)` when logging itself fails.
 * @param {Function} params.onExit - called once with `{ exitCode, code, signal, error }`.
 */
export const attachChildExitHandlers = ({ child, command, label, errorLabel = label, log, onLogError = () => {}, onExit }) => {
  let finished = false;
  let processError = null;
  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    const missing = !Number.isInteger(code);
    if (signal || (missing && !processError)) {
      log(`${label} ${describeChildExit({ command, code, signal })}`, { level: 'error' }).catch(logError => onLogError(logError, 'log_child_signal_exit'));
    }
    onExit({ exitCode: signal || missing || (processError && code === 0) ? 1 : code, code, signal, error: processError });
  };
  child.once('close', finish);

  child.on('error', error => {
    log(`${errorLabel} Process error: ${error.message}`, { level: 'error' }).catch(logError => onLogError(logError, 'log_child_process_error'));
    processError ??= error;
    // A failed spawn has no PID. Failed IPC, cancellation or kill can
    // also emit error while a real child still owns its workspace.
    if (!child.pid) finish(null, null);
  });
};

export default { describeChildExit, isLikelyOutOfMemoryExit, findFatalMemoryMarker, attachChildExitHandlers };
