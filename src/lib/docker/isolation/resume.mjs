/**
 * `$ --resume` / `$ --resume-all` wrappers (start-command >= 0.33.0).
 *
 * Issue #2189 reported that a killed working session was only ever *offered*
 * for resume, and that when Hive Mind did resume one it had to start a fresh
 * isolated run — the container the work had happened in, with its clone, its
 * build cache and its half-finished branch, was thrown away. The missing
 * capability was filed upstream as link-foundation/start#162 and delivered in
 * `start-command@0.33.0`:
 *
 *   - `$ --resume <id> -- <command>` re-enters an existing execution. For a
 *     stopped docker session it commits the container filesystem and runs the
 *     new command in a container derived from that snapshot, so the workspace
 *     survives. The execution UUID is preserved, so `--status`, `--list` and
 *     `--upload-log` keep addressing one logical session across restarts.
 *   - `$ --resume-all` re-attaches a completion watcher to every execution
 *     still marked running and reconciles the ones that ended unsupervised. It
 *     never restarts work silently.
 *
 * Both are additive: a Hive Mind talking to an older `$` gets a clean
 * `unsupported` result and the caller falls back to its previous behaviour.
 * Neither wrapper throws.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2189
 * @see https://github.com/link-foundation/start/issues/162
 */

import { confirmedDockerOutput } from '../receipt.mjs';
import { removeStoppedContainer, removeOwnedSnapshot, verifySnapshotCleanup, snapshotImageName } from './snapshot-proof.mjs';
import { probeCommand } from '../../runtime/probe-deadline.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { describeChildExit } from '../../runtime/child-exit.mjs';
import { findStartCommandBinary, getCommandStreamDollar, START_COMMAND_MISSING_ERROR } from '../../cli/start-command-cli.mjs';
import { execFile } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
export const RESUME_STARTUP_WINDOW_MS = 10000;

/**
 * Observe a resumed container for shell startup failures. Other exits belong
 * to normal completion monitoring. An unavailable probe never authorizes a
 * second launch: the accepted replacement may still be running.
 */
export async function checkResumedDockerStartup(containerName, { executionUuid, expectedId, verbose = false, waitMs = RESUME_STARTUP_WINDOW_MS, pollMs = 250, run = execFileAsync, sleep = interruptibleDelay, now = Date.now } = {}) {
  const deadline = now() + waitMs;
  const format = '[{{json .Id}},{{json .Name}},{{json (index .Config.Labels "start-command.uuid")}},{{json .State}}]';
  let id = expectedId;
  let started;
  try {
    while (true) {
      const options = { timeout: Math.max(250, Math.min(5000, deadline - now())), maxBuffer: 65536 };
      const receipt = await run('docker', ['container', 'inspect', '--format', format, '--', containerName], options);
      if (!confirmedDockerOutput(receipt)) throw new Error('Incomplete Docker inspection');
      const [actual, name, uuid, state] = JSON.parse(receipt.stdout);
      if (!executionUuid || uuid !== executionUuid || name !== '/' + containerName || !/^[a-f0-9]{64}$/u.test(actual) || (id && id !== actual)) throw new Error('Unverified resume identity');
      id = actual;
      if (state.Status !== 'created') {
        if (!(Date.parse(state.StartedAt) > 0) || (started && started !== state.StartedAt)) throw new Error('Unverified resume generation');
        started = state.StartedAt;
      }
      if (state.Running === false && state.Status === 'exited') {
        const exitCode = state.ExitCode;
        const durationMs = Date.parse(state.FinishedAt) - Date.parse(state.StartedAt);
        // Only current-container evidence establishes a failed start. A late
        // exit 126/127 may be an error inside the task rather than its launch.
        const failed = [126, 127].includes(exitCode) && Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= RESUME_STARTUP_WINDOW_MS;
        const error = failed ? `Automatic recovery could not start: container ${containerName} exited with code ${exitCode} after ${Math.round(durationMs / 1000)} seconds.` : null;
        if (verbose) console.log(`[VERBOSE] Resume startup for ${containerName}: ${state.Status}, exit ${exitCode}, ${durationMs}ms`);
        return { failed, exitCode, error };
      }
      if (now() >= deadline) return { failed: false, exitCode: null, error: null, uncertain: state.Status !== 'running' || state.Running !== true };
      await sleep(Math.min(pollMs, deadline - now()));
    }
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] Could not inspect resume startup for ${containerName}: ${error?.message || error}`);
    return { failed: false, exitCode: null, error: null, uncertain: true };
  }
}

/** Remove the derived artifacts of a confirmed failed snapshot resume. */
export async function cleanupFailedResumeSnapshot(result, { originalName, originalId, executionUuid, verbose = false, run = execFileAsync } = {}) {
  const failure = reason => ({ success: false, error: `Cleanup unconfirmed for container ${result?.sessionName || '(unknown)'}, image ${result?.snapshotImage || '(unknown)'}: ${reason}.` });
  try {
    const proof = await verifySnapshotCleanup(result, { originalName, originalId, executionUuid, run, failed: true });
    if (!proof) return failure('snapshot identity, startup failure or preservation unverified');
    if (!(await removeStoppedContainer(proof.id, run))) return failure('missing container removal receipt');
    if (!(await removeOwnedSnapshot(result.snapshotImage, executionUuid, run, proof.image))) return failure('image ownership or removal unconfirmed');
    if (verbose) console.log('[VERBOSE] Removed failed resume', proof.id, proof.image);
    return { success: true, error: null };
  } catch (error) {
    return failure(error?.code || error?.name);
  }
}

/** Strategies `$ --resume` can pick, mirroring upstream `ResumeMode`. */
export const RESUME_MODES = Object.freeze({
  DOCKER_START: 'docker-start',
  DOCKER_SNAPSHOT: 'docker-snapshot',
  RELAUNCH: 'relaunch',
});

/** Outcomes `$ --resume-all` reports per execution, mirroring `ResumeAllAction`. */
export const RESUME_ALL_ACTIONS = Object.freeze({
  REATTACHED: 'reattached',
  RUNNING: 'running',
  PAUSED: 'paused',
  RECONCILED: 'reconciled',
  UNKNOWN: 'unknown',
});

/**
 * Does this `$` failure mean the verb does not exist yet?
 *
 * An older binary rejects the flag while parsing, long before it looks at the
 * store. Distinguishing that from a real refusal ("session is still running")
 * is what lets the caller degrade gracefully instead of reporting a bug.
 *
 * @param {string} message - stderr/message from the failed invocation
 * @returns {boolean}
 */
export function isUnsupportedStartCommandVerb(message) {
  const text = String(message || '').toLowerCase();
  // 0.32.1 answers `$ --resume-all` with `Error: Unknown wrapper option:
  // --resume-all` (verified against the pinned pre-0.33.0 binary), and other
  // argument parsers word it differently; match the family, not one string.
  return /^(?:error: )?(?:unknown (?:wrapper )?(?:option|argument|flag)|unrecognized option|invalid option|no such option):? ['"`]?--resume(?:-all)?['"`]?$/.test(text.trim());
}

/**
 * Parse the `executionResume` block `$ --resume --output-format json` prints.
 *
 * Tolerates links notation too (`executionResume` followed by indented
 * `key value` pairs), because an operator's `$` may default to it.
 *
 * @param {string} output - Raw stdout
 * @returns {{uuid: string|null, mode: string|null, backend: string|null, sessionName: string|null, previousSessionName: string|null, snapshotImage: string|null, command: string|null, message: string|null}}
 */
export function parseExecutionResumeOutput(output) {
  const empty = { uuid: null, mode: null, backend: null, sessionName: null, previousSessionName: null, snapshotImage: null, command: null, message: null };
  const raw = (output || '').trim();
  if (!raw) return empty;
  const str = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length !== 1) return empty;
    const data = Array.isArray(parsed) ? parsed[0] : parsed;
    if (data?.success === false || data?.error) return empty;
    return {
      ...(data?.identifier !== undefined && { identifier: str(data.identifier) }),
      uuid: str(data?.uuid),
      mode: str(data?.mode),
      backend: str(data?.backend),
      sessionName: str(data?.sessionName),
      previousSessionName: str(data?.previousSessionName),
      snapshotImage: str(data?.snapshotImage),
      command: str(data?.command),
      message: str(data?.message),
    };
  } catch {
    // Links notation — fall through.
  }
  // Links notation indents `key value`; `--output-format text` prints
  // `Label:   value`. The optional colon covers both with one expression.
  const readField = name => {
    const match = raw.match(new RegExp(`^\\s*${name}\\s*:?\\s+"?([^"\\n]+)"?\\s*$`, 'mi'));
    return str(match?.[1]);
  };
  return {
    ...(readField('identifier') && { identifier: readField('identifier') }),
    uuid: readField('uuid'),
    mode: readField('mode') || readField('Resume Mode'),
    backend: readField('backend'),
    sessionName: readField('sessionName') || readField('Session Name'),
    previousSessionName: readField('previousSessionName'),
    snapshotImage: readField('snapshotImage'),
    command: readField('command'),
    message: readField('message'),
  };
}

/**
 * Parse the `executionResumeAll` block `$ --resume-all --output-format json`
 * prints. Anything unparseable yields an empty list rather than a throw — a
 * startup reconciliation must never be able to stop the bot from starting.
 *
 * @param {string} output - Raw stdout
 * @returns {Array<{uuid: string|null, backend: string|null, sessionName: string|null, state: string|null, action: string|null, exitCode: number|null, message: string|null}>}
 */
export function parseExecutionResumeAllOutput(output) {
  return confirmedInventory(output) ?? [];
}

function confirmedInventory(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const records = Array.isArray(parsed) ? parsed : parsed?.executions;
  if (!Array.isArray(records) || parsed.error || parsed.success === false || (parsed.count !== undefined && parsed.count !== records.length)) return null;
  const seen = new Set();
  for (const entry of records) {
    if (entry?.error || entry?.success === false || typeof entry?.uuid !== 'string' || !entry.uuid.trim() || seen.has(entry.uuid.trim()) || !Object.values(RESUME_ALL_ACTIONS).includes(entry.action) || (entry.exitCode != null && !Number.isSafeInteger(entry.exitCode))) return null;
    seen.add(entry.uuid.trim());
  }
  const str = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
  return records.map(entry => ({
    uuid: entry.uuid.trim(),
    backend: str(entry.backend),
    sessionName: str(entry.sessionName),
    state: str(entry.state),
    action: entry.action,
    exitCode: entry.exitCode ?? null,
    message: str(entry.message),
  }));
}

/**
 * Normalize what `command-stream`'s `$` hands back for one invocation.
 *
 * `$` does *not* throw on a non-zero exit — it resolves with `code` set (checked
 * against command-stream in experiments/issue-2189-start-command-resume.mjs).
 * Reading only the resolved value would therefore report every refusal
 * ("session is still running", "no execution found", "unknown wrapper option")
 * as a successful resume. Both shapes are folded into one verdict here.
 *
 * @param {object|null} result - Resolved value from `$`
 * @param {*} [error] - Rejection from `$`, when it threw instead
 * @returns {{ok: boolean, stdout: string, message: string|null, unsupported: boolean}}
 */
function interpretStartCommandResult(result, error = null) {
  const source = error || result || {};
  const stdout = source.stdout?.toString?.().trim() || '';
  const stderr = source.stderr?.toString?.().trim() || '';
  const code = Number.isFinite(source.code) ? source.code : 1;
  if (!error && code === 0 && !source.signal) return { ok: true, stdout, message: null, unsupported: false };
  // describeChildExit is the repository's single vocabulary for "how a child
  // ended" (issue #2135); command-stream has already normalized a signalled
  // exit to 128+signum by this point, so the code is all there is to say.
  const message = stderr || source.message || describeChildExit({ command: 'start-command', code });
  return { ok: false, stdout, message, unsupported: !source.signal && isUnsupportedStartCommandVerb([stderr, stdout].join('\n')) };
}

function matchesResume(parsed, identifier, executionUuid, containerName) {
  const { uuid, sessionName, mode, previousSessionName, snapshotImage } = parsed;
  if (!uuid || !sessionName || (parsed.identifier !== undefined && parsed.identifier !== identifier) || !Object.values(RESUME_MODES).includes(mode)) return false;
  const source = mode === RESUME_MODES.DOCKER_SNAPSHOT ? previousSessionName : sessionName;
  if (!source || (executionUuid ? uuid !== executionUuid : ![uuid, source].includes(identifier))) return false;
  if (mode !== RESUME_MODES.RELAUNCH && (parsed.backend !== 'docker' || (containerName && source !== containerName))) return false;
  if (mode !== RESUME_MODES.DOCKER_SNAPSHOT) return !previousSessionName && !snapshotImage;
  if (!sessionName.startsWith(source)) return false;
  const attempt = /^-resume-([1-9]\d*)$/.exec(sessionName.slice(source.length))?.[1];
  return !!attempt && snapshotImage === snapshotImageName(source, attempt);
}

const managedEnvironment = () => ({ ...process.env, HIVE_MIND_MANAGED_CLEANUP: '1' });

export function retainedEnvironment(containerName, executionUuid) {
  const dockerGuard = fileURLToPath(new URL('../../../docker-retained-resume/', import.meta.url));
  const env = managedEnvironment();
  env.HIVE_MIND_RESUME_SOURCE = containerName || '';
  env.HIVE_MIND_RESUME_IMAGE = containerName ? snapshotImageName(containerName, '').slice(0, -1) : '';
  env.HIVE_MIND_RESUME_UUID = executionUuid || '';
  env.HIVE_MIND_RESUME_ORIGINAL_PATH = env.PATH;
  env.HIVE_MIND_RESUME_DOCKER_BIN = env.START_DOCKER_BIN || 'docker';
  env.PATH = dockerGuard + delimiter + env.PATH;
  env.START_DOCKER_BIN = join(dockerGuard, 'docker');
  return env;
}

/**
 * Re-enter an existing execution via `$ --resume <identifier> [-- <command>]`.
 *
 * With a `command`, a stopped docker session is snapshotted and the command runs
 * against that snapshot, so the work already on disk is preserved — this is the
 * "re-enter the same container" half of issue #2189. Without one, the stored
 * command is re-run in place.
 *
 * The command is passed as a single argument after `--`, exactly like the launch
 * path does: start-command 0.33.0 preserves argv boundaries and runs a lone
 * argument verbatim as a shell script, so no quoting is lost.
 *
 * @param {string} identifier - Execution UUID or session name
 * @param {Object} [options]
 * @param {string|null} [options.command] - Command to run against the resumed session
 * @param {boolean} [options.verbose]
 * @param {boolean} [options.requireRetained] - Refuse a fresh Docker launch
 * @returns {Promise<{success: boolean, unsupported: boolean, uuid: string|null, mode: string|null, backend: string|null, sessionName: string|null, previousSessionName: string|null, snapshotImage: string|null, message: string|null, output: string, error: string|null}>}
 */
export async function resumeIsolatedSession(identifier, { command = null, verbose = false, requireRetained = false, executionUuid, containerName } = {}) {
  const base = { success: false, unsupported: false, uuid: null, mode: null, backend: null, sessionName: null, previousSessionName: null, snapshotImage: null, message: null, output: '', error: null };
  if (!identifier) return { ...base, error: 'No execution identifier was given to resume.' };

  const binPath = await findStartCommandBinary();
  if (!binPath) {
    if (verbose) console.log('[VERBOSE] isolation-runner: cannot resume - $ binary not found');
    return { ...base, unsupported: true, error: START_COMMAND_MISSING_ERROR };
  }

  try {
    let raw;
    if (requireRetained) {
      const env = retainedEnvironment(containerName, executionUuid);
      const args = ['--resume', identifier, '--output-format', 'json', ...(command ? ['--', command] : [])];
      raw = { code: 0, ...(await execFileAsync(binPath, args, { env, timeout: 120_000, maxBuffer: 1024 * 1024 })) };
    } else {
      const $ = await getCommandStreamDollar();
      const launch = $({ env: managedEnvironment(), mirror: false, stdin: 'ignore', interactive: false });
      raw = command ? await launch`${binPath} --resume ${identifier} --output-format json -- ${command}` : await launch`${binPath} --resume ${identifier} --output-format json`;
    }
    const { ok, stdout, message, unsupported } = interpretStartCommandResult(raw);
    if (!ok) {
      if (verbose) console.log(`[VERBOSE] isolation-runner: $ --resume ${identifier} refused${unsupported ? ' (verb not supported by this $ build)' : ''}: ${message}`);
      return { ...base, unsupported, uncertain: !unsupported, output: stdout, error: message };
    }
    const parsed = parseExecutionResumeOutput(stdout);
    if (!matchesResume(parsed, identifier, executionUuid, containerName)) {
      return { ...base, uncertain: true, output: stdout, error: 'Missing or inconsistent start-command resume receipt. Inspect the execution before retrying.' };
    }
    if (requireRetained && ![RESUME_MODES.DOCKER_START, RESUME_MODES.DOCKER_SNAPSHOT].includes(parsed.mode)) {
      return { ...base, uncertain: true, output: stdout, error: 'start-command did not confirm a retained-container resume.' };
    }
    if (verbose) {
      console.log(`[VERBOSE] isolation-runner: $ --resume ${identifier} → mode=${parsed.mode || '(unknown)'} session=${parsed.sessionName || '(unknown)'} uuid=${parsed.uuid || '(unknown)'}`);
    }
    return { ...base, ...parsed, success: true, output: stdout };
  } catch (error) {
    const { stdout, message, unsupported } = interpretStartCommandResult(null, error);
    if (verbose) console.log(`[VERBOSE] isolation-runner: $ --resume ${identifier} failed${unsupported ? ' (verb not supported by this $ build)' : ''}: ${message}`);
    return { ...base, unsupported, uncertain: !unsupported, output: stdout, error: message };
  }
}

/**
 * Reconcile every execution still marked running via `$ --resume-all`.
 *
 * Run at bot startup: the detached-docker completion watchers are children of
 * the process that launched them, so a bot restart leaves every running
 * container unsupervised — its exit would never be written to the log footer,
 * which is one of the ways issue #2189's session stayed in limbo. `--resume-all`
 * re-attaches a watcher to what is alive and finalizes what died meanwhile. It
 * starts no work on its own.
 *
 * @param {Object} [options]
 * @param {boolean} [options.verbose]
 * @returns {Promise<{success: boolean, unsupported: boolean, executions: Array<Object>, output: string, error: string|null}>}
 */
export async function resumeAllIsolationSessions({ verbose = false } = {}) {
  const base = { success: false, unsupported: false, executions: [], output: '', error: null };
  const binPath = await findStartCommandBinary();
  if (!binPath) {
    if (verbose) console.log('[VERBOSE] isolation-runner: cannot run $ --resume-all - $ binary not found');
    return { ...base, unsupported: true, error: START_COMMAND_MISSING_ERROR };
  }

  try {
    const $ = await getCommandStreamDollar();
    let raw;
    try {
      const helper = fileURLToPath(new URL('./resume-watchers.mjs', import.meta.url));
      const { stdout } = await promisify(execFile)(process.execPath, [helper, binPath], { timeout: 60000 });
      raw = { code: 0, stdout };
    } catch (error) {
      if (error.code !== 78) throw error;
      raw = await probeCommand($, { env: managedEnvironment(), mirror: false, signal: AbortSignal.timeout(60000) })`${binPath} --resume-all --output-format json`;
    }
    const { ok, stdout, message, unsupported } = interpretStartCommandResult(raw);
    if (!ok) {
      if (verbose) console.log(`[VERBOSE] isolation-runner: $ --resume-all refused${unsupported ? ' (verb not supported by this $ build)' : ''}: ${message}`);
      return { ...base, unsupported, output: stdout, error: message };
    }
    const executions = confirmedInventory(stdout);
    if (!executions) return { ...base, output: stdout, error: 'The start-command execution inventory is incomplete or invalid.' };
    if (verbose) {
      const summary = executions.map(entry => `${entry.action}:${entry.sessionName || entry.uuid}`).join(', ') || '(none)';
      console.log(`[VERBOSE] isolation-runner: $ --resume-all reconciled ${executions.length} execution(s): ${summary}`);
    }
    return { ...base, success: true, executions, output: stdout };
  } catch (error) {
    const { stdout, message, unsupported } = interpretStartCommandResult(null, error);
    if (verbose) console.log(`[VERBOSE] isolation-runner: $ --resume-all failed${unsupported ? ' (verb not supported by this $ build)' : ''}: ${message}`);
    return { ...base, unsupported, output: stdout, error: message };
  }
}
