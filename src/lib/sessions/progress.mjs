#!/usr/bin/env node
import { promptText } from '../prompts/prompt-text.mjs';

/**
 * Issue #2247 (H3): stop restarting a session that produces the same outcome.
 *
 * Two of the three 2026-09-13 `--model formal-ai` reproduction runs restarted
 * five times, and each restart was byte-identical to the one before it:
 *
 *   - Scala (`--tool agent`): every session wrote `Main.scala`, failed to run
 *     it (`/bin/sh: 1: scala: not found`), reported "Created and verified" and
 *     committed nothing, so `git status --porcelain` kept reporting the same
 *     single untracked file and the loop kept firing;
 *   - Rust (`--tool codex`): every session echoed the same raw issue JSON and
 *     changed nothing at all.
 *
 * Ten AI sessions were paid for, and the tenth had exactly the same information
 * the first one had. A restart is only worth its cost when something changed
 * between the two sessions, so this module fingerprints what a session ended
 * with - the state of the working tree - and reports a repeat so the caller
 * can stop with the remaining budget unspent.
 *
 * `HEAD` is part of the fingerprint as well: a session that commits has made
 * progress even when its (now clean) `git status` looks the same as the
 * previous one's.
 *
 * Scratch directories are filtered out for the reason spelled out in
 * `src/lib/agents/ai-tool-scratch.mjs`: `.formal-ai/` is rewritten by every session,
 * so an unfiltered status would make two identical sessions look different and
 * defeat the whole check - on exactly the runs that motivated it.
 *
 * The record is a module-level singleton for the same reason
 * `src/lib/automation/auto-restart-budget.mjs` is one: the primary session, the watch loop
 * and the auto-merge loop are separate modules invoked in sequence by
 * `solve.mjs`, they never see each other's state, and one `solve` process
 * handles exactly one logical run.
 *
 * Issue #2313: an identical outcome only proves "no progress" when the second
 * session was given a different input. In the 2026-09-27 Kotlin run Formal AI
 * got a byte-identical prompt on every restart, so the stop described solve's
 * own input, not the model. Each session's input (the feedback lines it was
 * started with, minus the restart counter) is fingerprinted too. When the
 * outcome repeats after an unchanged input, the loop changes the input - it
 * tells the next session that the previous two ended identically - instead of
 * stopping; only a repeat after a changed input stops the run.
 *
 * Issue #2839: the final message is NOT part of the fingerprint. In the
 * 2026-10-09 stylist-svelte run (`--tool codex`) restarts 2/5-5/5 all started
 * and ended on `edee6d7` with a clean tree, yet the breaker never fired: the
 * model paraphrased the same blocker every time ("CI remains blocked:
 * `modules/business` is inaccessible..." / "...still returns 404..."), and a
 * word-for-word hash of free text treats every paraphrase as progress. What a
 * session can actually change is the branch (`HEAD`) and the working tree, so
 * only those are compared. The failing checks the next session would be asked
 * to fix are a function of `HEAD` (CI runs on that commit) and are part of the
 * session's input fingerprint through its feedback lines. The message is still
 * recorded, for the stop comment and the escalation prompt.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2247
 * @see https://github.com/link-assistant/hive-mind/issues/2313
 * @see https://github.com/link-assistant/hive-mind/issues/2839
 */

import { createHash } from 'node:crypto';

import { commitUncommittedChangesOnCriticalError, describePreservedWork } from '../git/critical-error-commit.mjs';
import { filterAiToolScratchFromStatus } from '../agents/ai-tool-scratch.mjs';
import { ensurePullRequestStaysDraftAfterFailure } from '../github/pulls/pr-draft-state.mjs';
import { reportAutomationStop } from '../automation/automation-stop-reporting.mjs';
import { getRemainingAutoRestartIterations } from '../automation/auto-restart-budget.mjs';

/** Stop reason published through the #2144 automation-stop registry. */
export const NO_PROGRESS_STOP_REASON = 'no_progress_between_sessions';

/** Issue #2293: the same checks failed with the same output restart after restart. */
export const REPEATED_CI_FAILURE_STOP_REASON = 'repeated_ci_failure';

/** NUL cannot occur in a commit hash, a status line, or a chat message. */
const FINGERPRINT_SEPARATOR = String.fromCharCode(0);
const STATUS_PREVIEW_LINES = 10;

const noopLog = async () => {};

/** Collapse whitespace so cosmetic reflow is not read as a different answer. */
export const normalizeSessionMessage = text =>
  String(text ?? '')
    .replace(/\s+/gu, ' ')
    .trim();

/**
 * Hash what a session ended with: the working tree and the commit.
 *
 * Issue #2839: `finalMessage` is accepted (callers pass the whole outcome) but
 * deliberately ignored - a paraphrase of the same blocker is not progress.
 *
 * @param {Object} [params]
 * @param {string} [params.gitStatus] - `git status --porcelain`, scratch already filtered
 * @param {string} [params.head] - the commit the branch points at afterwards
 * @returns {string} short hex digest
 */
export const buildSessionFingerprint = ({ gitStatus = '', head = '' } = {}) =>
  createHash('sha256')
    .update([normalizeSessionMessage(gitStatus), String(head ?? '').trim()].join(FINGERPRINT_SEPARATOR))
    .digest('hex')
    .slice(0, 16);

/**
 * Fingerprint the input a session was started with. The restart counter
 * (`Auto-restart 2/5`) is not a change a model can act on, so it is ignored.
 *
 * @param {string[]|null} [feedbackLines]
 * @returns {string} short hex digest ('' for no feedback at all)
 */
export const buildSessionInputFingerprint = (feedbackLines = []) => {
  const text = normalizeSessionMessage((feedbackLines || []).join('\n').replace(/\(?(Auto-)?restart \d+(\/\d+)?\)?/giu, ''));
  return text ? createHash('sha256').update(text).digest('hex').slice(0, 16) : '';
};

let sessions = [];
let lastVerdict = null;
let pendingInput = '';
let pendingEscalation = null;

/**
 * Remember the input of the session that is about to start; the next
 * `recordSessionOutcome` attaches it to that session's outcome.
 *
 * @param {string[]|null} [feedbackLines]
 */
export const noteSessionInput = feedbackLines => {
  pendingInput = buildSessionInputFingerprint(feedbackLines);
};

/**
 * Record what one AI session ended with.
 *
 * @param {Object} params
 * @param {string} [params.finalMessage]
 * @param {string} [params.gitStatus]
 * @param {string} [params.head]
 * @param {string|null} [params.sessionId]
 * @param {string|null} [params.logFile] - this session's log, named in the stop comment
 * @param {string|null} [params.label] - e.g. `Auto-restart 2/5`
 * @param {string} [params.input] - input fingerprint, defaults to the last `noteSessionInput`
 * @param {boolean} [params.stallEvidence] - false for a session whose task is not
 *   reflected in git (a completion restart that only edits the pull request
 *   description, issue #3469): it is recorded, so the next session is compared
 *   with it, but it is never itself reported as a repeat
 * @returns {{fingerprint: string, repeated: boolean, inputChanged: boolean, previous: Object|null, current: Object, occurrences: number}}
 */
export const recordSessionOutcome = ({ finalMessage = '', gitStatus = '', head = '', sessionId = null, logFile = null, label = null, input = pendingInput, stallEvidence = true } = {}) => {
  const fingerprint = buildSessionFingerprint({ gitStatus, head });
  const previous = sessions.length > 0 ? sessions[sessions.length - 1] : null;
  const current = { fingerprint, input, sessionId, logFile, label, stallEvidence, finalMessage: normalizeSessionMessage(finalMessage), gitStatus: String(gitStatus ?? '').trim(), head: String(head ?? '').trim() };
  pendingInput = '';
  sessions.push(current);
  const occurrences = sessions.filter(entry => entry.fingerprint === fingerprint).length;
  // Only a session identical to the one immediately before it is a stall. A
  // fingerprint that comes back after real work happened in between is a
  // revert, not a loop, and the next session may well do something else.
  lastVerdict = { fingerprint, repeated: stallEvidence && previous !== null && previous.fingerprint === fingerprint, inputChanged: previous !== null && previous.input !== input, previous, current, occurrences };
  return lastVerdict;
};

/** The verdict for the most recently recorded session, or null before the first. */
export const getLastSessionProgress = () => lastVerdict;

export const getRecordedSessions = () => sessions.map(entry => ({ ...entry }));

/** Reset the record. Intended for tests and for a new logical run. */
export const resetSessionProgress = () => {
  sessions = [];
  lastVerdict = null;
  pendingInput = '';
  pendingEscalation = null;
};

/**
 * The lines that change the next session's input after two identical sessions
 * that were given the same input (#2313).
 *
 * @param {Object|null} verdict - from `recordSessionOutcome`
 * @returns {string[]}
 */
export const buildRepeatedSessionFeedback = verdict => {
  const lines = ['', promptText('prompt.templates.session-progress.buildRepeatedSessionFeedback.text1'), promptText('prompt.templates.session-progress.buildRepeatedSessionFeedback.text2')];
  if (verdict?.current?.finalMessage) lines.push(promptText('prompt.templates.session-progress.buildRepeatedSessionFeedback.text3', { value1: String(verdict.current.finalMessage.slice(0, 500)) }));
  const status = String(verdict?.current?.gitStatus || '').trim();
  if (status) lines.push(promptText('prompt.templates.session-progress.buildRepeatedSessionFeedback.text4'), '```', ...status.split('\n').slice(0, STATUS_PREVIEW_LINES), '```');
  lines.push(promptText('prompt.templates.session-progress.buildRepeatedSessionFeedback.text5'));
  return lines;
};

/**
 * Take (once) the feedback queued by `stopWhenSessionRepeated` for the next
 * session. Every restart funnels through `executeToolIteration`, which appends it.
 *
 * @returns {string[]}
 */
export const takeRepeatedSessionFeedback = () => {
  const verdict = pendingEscalation;
  pendingEscalation = null;
  return verdict ? buildRepeatedSessionFeedback(verdict) : [];
};

const readableProbe = result => result?.code === 0 && !result.signal && !result.error && !result.killed && !result.timedOut && result.stdout != null;
const probeHead = result => (readableProbe(result) && /^[a-f0-9]{7,64}$/iu.test(result.stdout.toString().trim()) ? result.stdout.toString().trim() : null);

/**
 * Read the working tree and record this session's outcome. Never throws: a
 * progress check that fails must not take the session down with it.
 *
 * @param {Object} params
 * @param {string} params.tempDir - the task workspace
 * @param {Object|null} [params.toolResult] - the runner's return value
 * @param {Function} params.$ - command-stream tagged template
 * @param {Function} [params.log]
 * @param {string|null} [params.logFile]
 * @param {string|null} [params.label]
 * @param {boolean} [params.stallEvidence] - see `recordSessionOutcome`
 * @returns {Promise<Object|null>} the verdict from `recordSessionOutcome`
 */
export const captureSessionOutcome = async ({ tempDir, toolResult = null, $: command, log = noopLog, logFile = null, label = null, stallEvidence = true } = {}) => {
  if (!tempDir || typeof command !== 'function') return null;
  const finalMessage = toolResult?.resultSummary || toolResult?.errorInfo?.message || toolResult?.lastMessage || '';
  let gitStatus;
  let head;
  try {
    // Issue #3922: internal probes; mirrored, a bare `<sha>` line reached the log and masking it
    // hid the same SHA in every commit link of the log.
    const statusResult = await command({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(30_000) })`git status --porcelain 2>&1`;
    if (!readableProbe(statusResult)) throw new Error('git status unavailable');
    gitStatus = filterAiToolScratchFromStatus(statusResult.stdout.toString().trim());
    const headResult = await command({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(30_000) })`git rev-parse HEAD 2>&1`;
    head = probeHead(headResult);
    if (!head) throw new Error('git HEAD unavailable');
  } catch (error) {
    // An unreadable working tree means an unusable fingerprint. Recording one
    // anyway would compare two unknowns and could stop a healthy run.
    await log(`⚠️  Session progress check skipped: ${error.message}`, { verbose: true });
    return null;
  }
  return recordSessionOutcome({ finalMessage, gitStatus, head, sessionId: toolResult?.sessionId || null, logFile, label, stallEvidence });
};

/** One line for verbose logs: what the restart loop decides from (issue #3469). */
export const describeVerdict = verdict => {
  if (!verdict) return 'no session recorded yet';
  const short = value => (value ? String(value).slice(0, 7) : 'unknown');
  return `repeated=${verdict.repeated} inputChanged=${verdict.inputChanged} occurrences=${verdict.occurrences} head=${short(verdict.current?.head)} previousHead=${short(verdict.previous?.head)} stallEvidence=${verdict.current?.stallEvidence !== false} last=${verdict.current?.label || verdict.current?.sessionId || 'unlabelled session'}`;
};

/** The workspace HEAD, or null when it cannot be read (the check then falls back to the verdict alone). */
const readHead = async ({ tempDir, command }) => {
  if (!tempDir || typeof command !== 'function') return null;
  try {
    const result = await command({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(30_000) })`git rev-parse HEAD 2>&1`;
    return probeHead(result);
  } catch {
    return null;
  }
};

const describeSession = (entry, fallback) => {
  const parts = [];
  if (entry?.label) parts.push(entry.label);
  if (entry?.sessionId) parts.push(`session \`${entry.sessionId}\``);
  if (entry?.logFile) parts.push(`log \`${entry.logFile}\``);
  return parts.length > 0 ? parts.join(', ') : fallback;
};

/**
 * Evidence lines for the stop comment: both sessions, and what they left behind.
 *
 * @param {Object} params
 * @param {Object|null} [params.previous]
 * @param {Object|null} [params.current]
 * @param {number|null} [params.remainingIterations] - budget deliberately left unused
 * @returns {string[]}
 */
export const buildNoProgressDetails = ({ previous = null, current = null, remainingIterations = null } = {}) => {
  const details = [`Previous session: ${describeSession(previous, 'not recorded')}`, `Identical session: ${describeSession(current, 'not recorded')}`];
  const status = String(current?.gitStatus || '').trim();
  if (status) {
    const lines = status.split('\n');
    const shown = lines.slice(0, STATUS_PREVIEW_LINES).join('\n');
    const omitted = lines.length > STATUS_PREVIEW_LINES ? `\n... and ${lines.length - STATUS_PREVIEW_LINES} more` : '';
    details.push(`Both sessions ended with the same working tree:\n\`\`\`\n${shown}${omitted}\n\`\`\``);
  } else {
    details.push('Neither session left anything uncommitted in the working tree.');
  }
  if (current?.head) details.push(`Both sessions ended on the same commit: \`${current.head}\`.`);
  if (typeof remainingIterations === 'number' && remainingIterations > 0) {
    details.push(`${remainingIterations} restart iteration${remainingIterations === 1 ? '' : 's'} of the configured budget ${remainingIterations === 1 ? 'was' : 'were'} left unused: another identical session would cost the same and end the same way.`);
  }
  return details;
};

/**
 * Publish the stop through the shared #2144 reporter, which deduplicates by
 * reason, so the run posts exactly one "no progress" comment.
 *
 * @param {Object} params
 * @param {Function} params.$
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.targetNumber
 * @param {string} [params.mode] - which loop stopped
 * @param {Object|null} [params.verdict] - from `recordSessionOutcome`
 * @param {number|null} [params.remainingIterations]
 * @param {Object|null} [params.preserved] - from `commitUncommittedChangesOnCriticalError`
 * @param {boolean} [params.verbose]
 * @param {Function} [params.log]
 * @returns {Promise<Object>} the reporter's result
 */
export const reportNoProgressStop = async ({ $: command, owner, repo, targetNumber, mode = null, verdict = null, remainingIterations = null, preserved = null, verbose = false, log = noopLog }) =>
  reportAutomationStop({
    $: command,
    owner,
    repo,
    targetNumber,
    reason: NO_PROGRESS_STOP_REASON,
    mode,
    message: 'Two consecutive AI sessions ended with the same working tree and the same commit although the second one was given different instructions, so another restart cannot produce a different result.',
    // Issue #2315: say where the uncommitted work went (never the PR branch).
    details: [...buildNoProgressDetails({ previous: verdict?.previous, current: verdict?.current, remainingIterations }), ...(preserved ? [describePreservedWork(preserved)] : [])],
    verbose,
    log,
  });

// Recorded like `lib/automation/auto-restart-exhaustion.mjs` records its own failure, and
// for the same reason: `solve.mjs` runs the two restart loops in sequence and
// neither returns through a common result object, so this is what lets
// `finalizeSolveProcess` exit non-zero instead of reporting a successful run.
let noProgressFailure = null;

/** @returns {boolean} true once a restart loop stopped for lack of progress */
export const hasNoProgressFailure = () => Boolean(noProgressFailure);

/** @returns {{reason: string, committed: boolean, pushed: boolean, occurrences: number}|null} */
export const getNoProgressFailure = () => noProgressFailure;

/** Clear the recorded failure. Intended for tests. */
export const resetNoProgressFailure = () => {
  noProgressFailure = null;
};

/**
 * Stop the run because the last two AI sessions were identical.
 *
 * Mirrors `failOnAutoRestartBudgetExhausted`: log it, preserve whatever the
 * sessions left uncommitted (the Scala run's `Main.scala` was never committed
 * and died with its temporary clone), publish one comment, and record the
 * failure so the process exits non-zero.
 *
 * Never throws: a failed commit or comment must not mask the stop itself.
 *
 * @param {Object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|null} params.prNumber - comment skipped when absent
 * @param {string} params.tempDir
 * @param {string|null} params.branchName
 * @param {Function} params.$
 * @param {Function} params.log
 * @param {Function} params.formatAligned
 * @param {Object|null} params.verdict - from `recordSessionOutcome`
 * @param {string} [params.mode] - which loop stopped
 * @param {number|null} [params.remainingIterations]
 * @param {boolean} [params.verbose]
 * @returns {Promise<{reason: string, committed: boolean, pushed: boolean, occurrences: number}>}
 */
export const failOnNoProgressBetweenSessions = async ({ owner, repo, prNumber, tempDir, branchName, $: command, log = noopLog, formatAligned = (icon, label, value) => `${icon} ${label} ${value}`, verdict = null, mode = null, remainingIterations = null, verbose = false }) =>
  stopWithoutProgress({
    owner,
    repo,
    prNumber,
    tempDir,
    branchName,
    $: command,
    log,
    formatAligned,
    reason: NO_PROGRESS_STOP_REASON,
    headline: ['NO PROGRESS BETWEEN SESSIONS', 'Stopping instead of repeating an identical session'],
    logLines: [
      ['Previous session:', describeSession(verdict?.previous, 'not recorded')],
      ['Identical session:', describeSession(verdict?.current, 'not recorded')],
    ],
    draftReason: 'no progress between sessions',
    preserveReason: 'stopped after two identical AI sessions',
    report: preserved => reportNoProgressStop({ $: command, owner, repo, targetNumber: prNumber, mode, verdict, remainingIterations, preserved, verbose, log }),
    remainingIterations,
    occurrences: verdict?.occurrences || 2,
  });

/**
 * Issue #2293: stop the run because the same checks failed with the same
 * output for `occurrences` restarts in a row, although each session in
 * between was free to change the code. Reported, preserved and recorded like
 * {@link failOnNoProgressBetweenSessions}, so the process exits non-zero.
 *
 * @param {Object} params - as {@link failOnNoProgressBetweenSessions}, with
 * @param {string[]} params.evidence - the failing checks, from `collectRestartEvidence`
 * @param {number} params.occurrences - identical restarts in a row
 * @returns {Promise<{reason: string, committed: boolean, pushed: boolean, occurrences: number}>}
 */
export const failOnRepeatedCiFailure = async ({ owner, repo, prNumber, tempDir, branchName, $: command, log = noopLog, formatAligned = (icon, label, value) => `${icon} ${label} ${value}`, evidence = [], occurrences, mode = null, remainingIterations = null, verbose = false }) =>
  stopWithoutProgress({
    owner,
    repo,
    prNumber,
    tempDir,
    branchName,
    $: command,
    log,
    formatAligned,
    reason: REPEATED_CI_FAILURE_STOP_REASON,
    headline: ['SAME CI FAILURE REPEATED', `The same checks failed with the same output ${occurrences} restarts in a row`],
    logLines: evidence.map(line => ['Evidence:', line]),
    draftReason: 'the same CI failure repeated',
    preserveReason: `stopped after the same CI failure ${occurrences} restarts in a row`,
    report: preserved =>
      reportAutomationStop({
        $: command,
        owner,
        repo,
        targetNumber: prNumber,
        reason: REPEATED_CI_FAILURE_STOP_REASON,
        mode,
        message: `The same checks failed with the same output after ${occurrences} AI sessions in a row, so another restart is unlikely to fix them.`,
        details: [...evidence, ...(typeof remainingIterations === 'number' && remainingIterations > 0 ? [`${remainingIterations} restart iteration${remainingIterations === 1 ? '' : 's'} of the configured budget left unused.`] : []), ...(preserved ? [describePreservedWork(preserved)] : [])],
        verbose,
        log,
      }),
    remainingIterations,
    occurrences,
  });

const stopWithoutProgress = async ({ owner, repo, prNumber, tempDir, branchName, $: command, log, formatAligned, reason, headline, logLines, draftReason, preserveReason, report, remainingIterations, occurrences }) => {
  await log('');
  await log(formatAligned('❌', ...headline), { level: 'error' });
  for (const [label, value] of logLines) await log(formatAligned('', label, value, 2), { level: 'error' });
  if (typeof remainingIterations === 'number' && remainingIterations > 0) {
    await log(formatAligned('', 'Budget left unused:', `${remainingIterations} restart iteration${remainingIterations === 1 ? '' : 's'}`, 2), { level: 'error' });
  }
  await log('');

  // Issue #2263: terminal failure must dominate any earlier readiness decision,
  // including the restart iteration's own finally block.
  if (prNumber) {
    await ensurePullRequestStaysDraftAfterFailure({ owner, repo, prNumber, $: command, log, formatAligned, reason: draftReason });
  }

  const preserved = await commitUncommittedChangesOnCriticalError({ tempDir, branchName, $: command, log, reason: preserveReason, push: true });

  if (prNumber) await report(preserved);

  noProgressFailure = { reason, committed: preserved.committed, pushed: preserved.pushed, target: preserved.target || null, recoveryBranch: preserved.recoveryBranch || null, occurrences };
  return noProgressFailure;
};

/**
 * The guard both restart loops run before spending an iteration.
 *
 * `watchUntilMergeable` and the watch loop reached the same conclusion the same
 * way in the 2026-09-13 runs - five identical sessions each - so they ask the
 * same question here rather than each keeping their own copy of it.
 *
 * @param {Object} params - as {@link failOnNoProgressBetweenSessions}, minus
 *   the verdict and the remaining budget, which are read from this module and
 *   from the shared restart budget.
 * @returns {Promise<Object|null>} the stop, or null when the last session
 *   differed from the one before it, or was given the same input as the one
 *   before it (the next input then changes), and the loop should continue
 */
export const stopWhenSessionRepeated = async ({ owner, repo, prNumber, tempDir, branchName, $: command, log = noopLog, formatAligned = (icon, label, value) => `${icon} ${label} ${value}`, mode = null, verbose = false }) => {
  const verdict = getLastSessionProgress();
  if (verbose) await log(`   [session-progress] ${mode || 'restart loop'}: ${describeVerdict(verdict)}`, { verbose: true });
  if (!verdict?.repeated) return null;
  // Issue #3469: the verdict describes the branch as the last session left it.
  // When the branch moved since (solve's own .gitkeep revert, a default-branch
  // merge, a push), the next session starts from a different commit with
  // different CI results, so two old identical sessions predict nothing.
  const head = await readHead({ tempDir, command });
  if (head && verdict.current?.head && head !== verdict.current.head) {
    await log(formatAligned('ℹ️', 'Progress check:', `the branch moved from ${verdict.current.head.slice(0, 7)} to ${head.slice(0, 7)} after the last session; restarting instead of stopping`, 2));
    return null;
  }
  // Issue #2313: the same input produced the same outcome - that says nothing
  // about the model. Change the input before concluding there is no progress.
  if (!verdict.inputChanged) {
    pendingEscalation = verdict;
    await log(formatAligned('🔁', 'Same input, same outcome:', 'the next session is told that the last two sessions ended identically', 2));
    return null;
  }
  return await failOnNoProgressBetweenSessions({ owner, repo, prNumber, tempDir, branchName, $: command, log, formatAligned, verdict, mode, remainingIterations: getRemainingAutoRestartIterations(), verbose });
};

export default { NO_PROGRESS_STOP_REASON, REPEATED_CI_FAILURE_STOP_REASON, buildNoProgressDetails, buildRepeatedSessionFeedback, buildSessionFingerprint, buildSessionInputFingerprint, captureSessionOutcome, describeVerdict, failOnNoProgressBetweenSessions, failOnRepeatedCiFailure, getLastSessionProgress, getNoProgressFailure, getRecordedSessions, hasNoProgressFailure, normalizeSessionMessage, noteSessionInput, recordSessionOutcome, reportNoProgressStop, resetNoProgressFailure, resetSessionProgress, stopWhenSessionRepeated, takeRepeatedSessionFeedback };
