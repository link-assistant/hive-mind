#!/usr/bin/env node
import { issueUrlFor as hostingIssueUrl } from '../../git-hosting/context.mjs';

/**
 * Issue #3211: success requires progress by this run.
 *
 * A `/claude … --model formal-ai` run made two turns (one `WebFetch`, then a
 * text that restated it), committed nothing, changed no file and posted no
 * comment - and was reported as `🎉 SUCCESS`, its pull request converted to
 * ready for review. The #2247 guard did run, but it measures the pull request's
 * diff against its base branch, and that pull request already had seven commits
 * from earlier sessions. A codex run that executed the same `gh issue view` 73
 * times ended the same way.
 *
 * What this run changed is measured against a baseline recorded when its first
 * working session starts:
 *
 *   - the branch head and its upstream: a new commit counts unless it is solver
 *     bookkeeping (the "Initial commit with task details" placeholder, its
 *     revert, the development log); pushing work committed earlier counts;
 *   - the working tree (`git status --porcelain`, AI tool scratch and the
 *     development log excluded): an uncommitted edit counts;
 *   - PR title, description and readiness across each AI turn;
 *   - comments the AI posted (a review answer is the work product of a
 *     comment-only session).
 *
 * When none of them moved, the run "finished without changes": the log and the
 * pull request say so, the pull request is not converted to ready, and solve
 * exits with {@link EXIT_CODE_SOLVE_NO_CHANGES} instead of 0, which Telegram
 * shows as ⚠️ and hive does not count as a failed worker.
 *
 * Anything that cannot be measured (a git error, no baseline, unreadable
 * comments) is never reported as "no change": a false "nothing happened" on
 * finished work is worse than a missed report. It does not mark the pull
 * request ready either (#3330): the pull request keeps its pre-run state and
 * says that the session's effect could not be verified.
 *
 * A Formal AI run that ended in a non-executed terminal state
 * (`planned_not_executed`, `blocked`) and committed nothing finished without
 * changes on that evidence alone (#3330); its comments are not read, so a
 * token that cannot read `/user` cannot turn it into "unmeasured".
 *
 * Exit codes of `solve` are documented in lib/cli/solve/exit-codes.mjs.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/3211
 * @module session-changes
 */

import { fingerprint, openRunChanges, saveRunChanges } from '../../../recovery/run-changes.mjs';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { lstat, open, readlink, stat } from 'node:fs/promises';

import { isAiToolScratchFile, isSolverBookkeepingFile } from '../../agents/ai-tool-scratch.mjs';
import { draftPlannerStop, writeDraftSessionReceipt } from '../../formal-ai/draft-session.mjs';
import { isFormalAiModel } from '../../formal-ai/model.mjs';
import { inspectSubmodules } from '../../git/submodules.mjs';
import { trackDraftWorkspace, ensurePullRequestIsReady, getInitialDraftState, markPullRequestLeftInDraft } from '../pulls/pr-draft-state.mjs';
import { describeObservedToolCallLoop, getObservedToolCallLoopHistory } from '../../agents/repeated-tool-call-breaker.mjs';
import { checkForAiCreatedComments } from '../solve/session-comments.mjs';
import { FINISHED_WITHOUT_CHANGES_MARKER, postTrackedComment, SESSION_EFFECT_UNVERIFIED_MARKER } from './tool-comments.mjs';
import { EXIT_CODE_SOLVE_NO_CHANGES, getSolveNoChangesExitCode } from '../../cli/solve/exit-codes.mjs';
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';

export { EXIT_CODE_SOLVE_NO_CHANGES };

/** Deliberate-draft kind recorded in lib/github/pulls/pr-draft-state.mjs. */
export const NO_SESSION_CHANGES_DRAFT_KIND = 'no_session_changes';

/** Deliberate-draft kind for a run whose effect could not be measured (#3330). */
export const SESSION_EFFECT_UNVERIFIED_DRAFT_KIND = 'session_effect_unverified';

/** The tail of this run's log searched for a Formal AI terminal state. */
const LOG_TAIL_BYTES = 8 * 1024 * 1024;

const QUIET = { mirror: false, capture: true };
const noopLog = async () => {};

/** Commits solve itself makes around a working session; none of them is work. */
const SOLVER_COMMIT_SUBJECTS = [/^Initial commit with task details/, /^Revert "Initial commit with task details/, /^Revert: Remove .* from initial commit/, /^Remove leftover .*\(post-cleanup fallback\)/, /^Add development log for /, /^Remove temporary CLAUDE\.md copy from AGENTS\.md/];

// A committed file is tracked: a commit under a path a repository may track
// (Formal AI's `data/cache/derivations/`) is work, not tool state. #3330: the
// pull request readiness gate uses the same predicate.
const isBookkeepingPath = isSolverBookkeepingFile;

/**
 * @param {{subject: string, files: string[]}} commit
 * @returns {boolean} true for solver bookkeeping, false for work
 */
export const isSolverCommit = ({ subject = '', files = [] } = {}) => {
  if (SOLVER_COMMIT_SUBJECTS.some(pattern => pattern.test(subject))) return true;
  return files.length > 0 && files.every(isBookkeepingPath);
};

/** The last Formal AI `terminal_state` in a log excerpt (plain, quoted or JSON-escaped). */
export const extractFormalAiTerminalState = text => {
  if (typeof text !== 'string') return null;
  let state = null;
  for (const match of text.matchAll(/terminal_state["\\\s:=]+([a-z][a-z_]*)/g)) state = match[1];
  return state;
};

/**
 * #3330: a Formal AI terminal state in which the plan was not carried out. Only
 * `executed` (and its variants) means Formal AI acted; anything else it reports
 * (`planned_not_executed`, `blocked`, ...) is a run that did nothing.
 */
export const isFormalAiNonExecutedState = state => typeof state === 'string' && state.length > 0 && !/^executed/.test(state);

let run = null;
export const resumeRunEnvironment = () => (run ? { ...process.env, HIVE_MIND_SOLVE_RUN: run.id } : process.env);
let baseline = null;
let verdict = null;

/** Forget the baseline and the verdict (tests; a new process starts clean anyway). */
export const resetSessionChanges = () => {
  run = null;
  baseline = null;
  verdict = null;
};

const readText = async (run, command) => {
  const result = await run;
  if (result?.code !== 0) throw new Error(`${command} exited with code ${result?.code}`);
  return (result.stdout ?? '').toString();
};

// Porcelain v2 includes staged blob IDs. An unstaged or untracked file can
// change without its status changing, so also stream those bytes into a digest.
// Never follow symlinks, open a FIFO or include a filename in an error.
async function workingTreeSnapshot(directory, text, $, depth = 0) {
  const snapshot = [];
  const signal = AbortSignal.timeout(15000);
  try {
    const children = await inspectSubmodules({ tempDir: directory, $, depth });
    for (const child of children) {
      if (child.missing) throw new Error();
      const nested = await readText($({ cwd: child.dir, mirror: false, signal })`git status --porcelain=v2 --no-renames --untracked-files=all -z`, 'submodule status');
      const content = await workingTreeSnapshot(child.dir, nested, $, depth + 1);
      if (content || child.commits.length || child.head !== child.base) snapshot.push([child.path, child.head, child.commits, content]);
    }
    for (const row of text.split('\0').filter(Boolean).sort()) {
      signal.throwIfAborted();
      const tracked = !row.startsWith('? ');
      const entry = tracked && /^1 (\S{2}) (?:\S+ ){6}(.+)$/s.exec(row);
      const path = tracked ? entry?.[2] : row.slice(2);
      if (!path || path.includes('\ufffd') || path.split('/').includes('..')) throw new Error();
      if (isAiToolScratchFile(path, { tracked }) || isBookkeepingPath(path)) continue;
      snapshot.push(row);
      if (children.some(child => child.path === path)) continue;
      if (tracked && ['.', 'D'].includes(entry[1][1])) continue;
      const file = join(directory, path);
      const info = await lstat(file);
      if (info.isSymbolicLink()) snapshot.push(fingerprint(await readlink(file, { encoding: 'buffer' })));
      else if (info.isFile()) {
        const hash = createHash('sha256');
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        for await (const bytes of createReadStream(file, { flags, signal })) hash.update(bytes);
        snapshot.push(hash.digest('hex'));
      } else throw new Error();
    }
  } catch {
    throw new Error('Working tree contents could not be measured');
  }
  return snapshot.length ? JSON.stringify(snapshot) : '';
}

const git = ({ $, tempDir }) => {
  const run = $({ cwd: tempDir, ...QUIET });
  return {
    head: () => readText(run`git rev-parse HEAD`, 'git rev-parse HEAD').then(text => text.trim()),
    // `@{u}` does not exist before the first push; that is "no upstream", not an error.
    upstream: async () => {
      const result = await run`git rev-parse --verify -q @{u}`;
      if (result?.code === 1 || /no upstream configured|no upstream branch/i.test(String(result?.stderr))) return null;
      const sha = (await readText(result, 'git rev-parse upstream')).trim();
      if (!sha) throw new Error('Empty upstream');
      return sha;
    },
    status: async () => {
      const text = await readText(run`git status --porcelain=v2 --no-renames --untracked-files=all -z`, 'git status');
      return workingTreeSnapshot(tempDir, text, $);
    },
    commits: async (from, to) => {
      const text = await readText(run`git log --format=%x1e%s --name-only ${`${from}..${to}`}`, 'git log');
      return text
        .split('\u001e')
        .filter(chunk => chunk.trim())
        .map(chunk => {
          const [subject, ...files] = chunk.split('\n');
          return { subject: subject.trim(), files: files.map(file => file.trim()).filter(Boolean) };
        });
    },
  };
};

const logSize = async logFile => {
  try {
    return logFile ? (await stat(logFile)).size : 0;
  } catch {
    return 0;
  }
};

/** What this run wrote to its log since the baseline (its last {@link LOG_TAIL_BYTES}). */
const readRunLog = async () => {
  if (!baseline?.logFile) return '';
  try {
    const end = await logSize(baseline.logFile);
    const start = Math.max(baseline.logOffset, end - LOG_TAIL_BYTES);
    if (end <= start) return '';
    const buffer = Buffer.alloc(end - start);
    const fd = await open(baseline.logFile, 'r');
    try {
      await fd.read(buffer, 0, buffer.length, start);
    } finally {
      await fd.close();
    }
    return buffer.toString('utf8');
  } catch {
    return '';
  }
};

async function readMetadata({ $, owner, repo, prNumber }) {
  if (!prNumber) return null;
  try {
    const probe = wrapDollarWithGhRetry($)({ ...QUIET, signal: AbortSignal.timeout(15000) });
    const json = await readText(probe`gh pr view ${prNumber} --repo ${owner}/${repo} --json title,body,isDraft`, 'gh pr view');
    const { title, body, isDraft } = JSON.parse(json);
    if (typeof title === 'string' && typeof body === 'string' && typeof isDraft === 'boolean') return fingerprint(JSON.stringify([title, body, isDraft]));
  } catch {
    // A partial or inaccessible PR cannot establish a no-op.
  }
  return null;
}

// Each AI turn starts after solve puts the PR in draft. Resume processes
// inherit the first git baseline and all completed segments' evidence.
export const captureSessionChangeBaseline = async ({ tempDir, $, log = noopLog, logFile = null, owner = null, repo = null, issueNumber = null, prNumber = null, model = null, now = new Date(), trackRun = false, env } = {}) => {
  if (baseline && !baseline.closed) return baseline;
  if (!tempDir || typeof $ !== 'function') return null;
  if (trackRun && owner && repo) trackDraftWorkspace({ owner, repo, tempDir });
  const context = { tempDir, $, owner, repo, issueNumber, prNumber, model, logFile, logOffset: await logSize(logFile), log };
  if (trackRun) run ??= await openRunChanges({ ...context, env });
  baseline = null;
  try {
    const repoGit = git(context);
    const original = run?.state.original ?? { wasReady: getInitialDraftState(context)?.isDraft === false, startedAt: now.toISOString(), head: await repoGit.head(), upstream: await repoGit.upstream(), status: fingerprint(await repoGit.status()) };
    if (!original.head || !original.status) throw new Error('Missing git baseline');
    baseline = { ...context, ...original, startedAt: new Date(original.startedAt), metadata: await readMetadata(context) };
    await log(`📌 Session change baseline: HEAD ${baseline.head.slice(0, 12)}, upstream ${baseline.upstream ? baseline.upstream.slice(0, 12) : 'none'}`, { verbose: true });
    if (run) run.state.original = original;
  } catch {
    if (run) run.state.unknown = true;
    await log('⚠️  Session change baseline could not be recorded', { verbose: true });
  }
  if (run) {
    run.state.active = true;
    await saveRunChanges(run, log);
  }
  return baseline;
};

export async function beginRestartChanges() {
  if (run && baseline) await captureSessionChangeBaseline({ ...baseline, trackRun: true });
}

// Seal evidence before any solver-owned PR edits, readiness or log commits.
export async function finishSessionChanges() {
  if (!run || !baseline || baseline.closed) return;
  const outcome = await evaluateSessionChanges(baseline);
  if (outcome.progress) run.state.evidence = outcome.evidence;
  if (!outcome.measured) run.state.unknown = true;
  run.state.active = false;
  await saveRunChanges(run, baseline.log);
  baseline.closed = outcome;
}

/** Whether `from..to` contains a commit that is work. History rewritten past `from` counts as work. */
const rangeHasWork = async (repoGit, from, to) => {
  if (!to || from === to) return false;
  if (!from) return true;
  const commits = await repoGit.commits(from, to);
  return commits.length === 0 || commits.some(commit => !isSolverCommit(commit));
};

const describeLoops = () => {
  const loops = getObservedToolCallLoopHistory();
  if (loops.length === 0) return '';
  const worst = loops.reduce((best, loop) => (loop.count > best.count ? loop : best));
  return `; it ${describeObservedToolCallLoop(worst)}`;
};

/**
 * Compare the run's current state with its baseline.
 *
 * @returns {Promise<{measured: boolean, progress: boolean, noChanges: boolean, evidence: (string|null), reason: (string|null), terminalState: (string|null)}>}
 */
export const evaluateSessionChanges = async ({ owner, repo, prNumber = null, issueNumber = null, $, log = noopLog } = {}) => {
  const unmeasured = { measured: false, progress: false, noChanges: false, evidence: null, reason: null, terminalState: null };
  if (run?.state.evidence) return { ...unmeasured, measured: true, progress: true, evidence: run.state.evidence };
  if (baseline?.closed) return run?.state.unknown && baseline.closed.measured ? { ...unmeasured, reason: 'run evidence could not be saved' } : baseline.closed;
  if (!baseline) return { ...unmeasured, reason: 'no session baseline was recorded' };
  const run$ = typeof $ === 'function' ? $ : baseline.$;
  let evidence = null;
  try {
    const repoGit = git({ $: run$, tempDir: baseline.tempDir });
    const [head, upstream] = [await repoGit.head(), await repoGit.upstream()];
    if (!head) throw new Error('Empty HEAD');
    if (await rangeHasWork(repoGit, baseline.head, head)) evidence = 'commit';
    else if (upstream && upstream !== baseline.upstream && (await rangeHasWork(repoGit, baseline.upstream || baseline.head, upstream))) evidence = 'push';
    else if (fingerprint(await repoGit.status()) !== baseline.status) evidence = 'working_tree';
    if (!evidence && baseline.prNumber && !baseline.closed) {
      const current = await readMetadata(baseline);
      if (!current || !baseline.metadata) return { ...unmeasured, reason: 'pull request metadata could not be read' };
      if (current !== baseline.metadata) evidence = 'pr_metadata';
    }
    if (!evidence && run?.state.unknown) return { ...unmeasured, reason: 'a prior session could not be measured' };
  } catch (error) {
    await log(`⚠️  Could not measure what this run changed: ${error.message}`, { verbose: true });
    return { ...unmeasured, reason: `git could not be read (${error.message})` };
  }
  // #3215: only a Formal AI run reports a terminal state; a Claude or Codex
  // session that merely reads or prints `terminal_state` must not be blamed on it.
  const terminalState = !evidence && isFormalAiModel(baseline.model) ? extractFormalAiTerminalState(await readRunLog()) : null;
  const finishedWithoutChanges = cause => ({ measured: true, progress: false, noChanges: true, evidence: null, reason: `${cause}${describeLoops()}`, terminalState });
  // #3330: Formal AI said it did not execute its plan, and git agrees; no comment
  // is needed (or readable: `/user` is forbidden for an installation token).
  if (!evidence && isFormalAiNonExecutedState(terminalState)) return finishedWithoutChanges(`Formal AI produced no change (terminal state: ${terminalState})`);
  if (!evidence) {
    const commented = await checkForAiCreatedComments({ sessionStartTime: baseline.startedAt, owner: owner || baseline.owner, repo: repo || baseline.repo, prNumber: prNumber || baseline.prNumber, issueNumber: issueNumber || baseline.issueNumber, $: run$, log, unknownAs: null });
    // #3215: comments that could not be read are not evidence of "no comment".
    if (commented === null) {
      await log("⚠️  Could not read this run's comments, so it is not judged as finished without changes", { verbose: true });
      return { ...unmeasured, reason: "this run's comments could not be read" };
    }
    if (commented) evidence = 'comment';
  }
  if (evidence) return { measured: true, progress: true, noChanges: false, evidence, reason: null, terminalState: null };
  return finishedWithoutChanges(terminalState ? `Formal AI produced no change (terminal state: ${terminalState})` : 'the session produced no change across commits, pushes, files, PR edits and comments');
};

/** #3330: the notice for a run whose effect could not be measured. */
export const buildSessionEffectUnverifiedComment = ({ reason, keptDraft = true }) => [`⚠️ **${SESSION_EFFECT_UNVERIFIED_MARKER}**`, '', `What this run changed could not be measured: ${reason || 'unknown reason'}.`, '', keptDraft ? 'So it was not marked ready for review: "ready" would claim a verified solution draft.' : 'The pull request was ready for review before this run, so it keeps that state.', 'Check the session log and the branch for what the session did, then mark it ready yourself or rerun the solver.'].join('\n');

export const buildFinishedWithoutChangesComment = ({ reason, keepsDraft = true }) => [`⚠️ **${FINISHED_WITHOUT_CHANGES_MARKER}**`, '', `This run made no commits, pushes, file changes, PR edits or comments. Reason: ${reason}.`, '', keepsDraft ? 'Nothing new is here to review, so it was not marked ready for review.' : 'The pull request was ready for review before this run, so it keeps that state.', 'Check the session log for what the session did, then rerun the solver or continue manually.'].join('\n');

/**
 * Called by verifyResults() before the pull request would be marked ready.
 *
 * A pull request that was ready for review before the run is not held in
 * draft: that would undo its pre-run state and, under `--auto-merge`, restart
 * the AI on finished work. The outcome is still reported and the exit code is
 * still {@link EXIT_CODE_SOLVE_NO_CHANGES}.
 *
 * #3330: an unmeasured run is not "finished without changes" (exit 0), but
 * it is not verified either: `keepsDraft` is true so the caller skips the
 * "solution draft verified" transition, and the pull request keeps the state it
 * had before the run.
 *
 * @returns {Promise<{noChanges: boolean, unmeasured: boolean, reason: (string|null), keepsDraft: boolean, exitCode: number}>}
 */
export const reportSessionWithoutChanges = async ({ owner, repo, prNumber, issueNumber = null, $, log = noopLog }) => {
  const outcome = await evaluateSessionChanges({ owner, repo, prNumber, issueNumber, $, log });
  if (process.env.HIVE_MIND_FORMAL_AI_DRAFT === '1' && baseline?.logFile) {
    const runLog = isFormalAiModel(baseline.model) ? await readRunLog() : '';
    const target = hostingIssueUrl(owner || baseline.owner, repo || baseline.repo, issueNumber || baseline.issueNumber);
    const terminalState = outcome.terminalState ?? extractFormalAiTerminalState(runLog) ?? (outcome.noChanges ? draftPlannerStop(runLog, target) : null);
    try {
      await writeDraftSessionReceipt(baseline.logFile, { ...outcome, terminalState });
    } catch (error) {
      await log(`⚠️  Could not write the Formal AI draft session receipt: ${error.code || 'unknown error'}`, { verbose: true });
    }
  }
  if (!outcome.measured) {
    verdict = null;
    return reportSessionEffectUnverified({ owner, repo, prNumber, reason: outcome.reason, $, log });
  }
  if (!outcome.noChanges) {
    verdict = null;
    return { noChanges: false, unmeasured: false, reason: null, keepsDraft: false, exitCode: 0 };
  }

  const keepsDraft = !(run?.state.original?.wasReady ?? getInitialDraftState({ owner, repo, prNumber })?.isDraft === false);
  if (keepsDraft) markPullRequestLeftInDraft({ owner, repo, prNumber, reason: outcome.reason, kind: NO_SESSION_CHANGES_DRAFT_KIND });
  verdict = { noChanges: true, reason: outcome.reason, owner, repo, prNumber, issueNumber, $, keepsDraft };
  if (!run) {
    await log(`\n⚠️  Finished without changes: ${outcome.reason}`, { level: 'warning' });
    await publishNoChanges(verdict, log);
  }
  return { noChanges: true, unmeasured: false, reason: outcome.reason, keepsDraft, exitCode: getSolveNoChangesExitCode() };
};

async function publishNoChanges({ owner, repo, prNumber, reason, keepsDraft, $ }, log) {
  if (run?.state.notified) return;
  try {
    const { ok, stderr } = (await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: buildFinishedWithoutChangesComment({ reason, keepsDraft }) })) || {};
    if (ok && run) {
      run.state.notified = true;
      await saveRunChanges(run, log);
    }
    if (!ok) await log(`  ⚠️  Could not post the finished-without-changes notice: ${stderr || 'unknown error'}`, { level: 'warning' });
  } catch (error) {
    await log(`  ⚠️  Could not post the finished-without-changes notice: ${error.message}`, { level: 'warning' });
  }
}

const reportSessionEffectUnverified = async ({ owner, repo, prNumber, reason, $, log }) => {
  await log(`\n⚠️  Could not verify the session's effect (${reason || 'unknown reason'}); the pull request keeps its pre-run state instead of being marked ready`, { level: 'warning' });
  const keptDraft = !(run?.state.original?.wasReady ?? getInitialDraftState({ owner, repo, prNumber })?.isDraft === false);
  if (keptDraft) markPullRequestLeftInDraft({ owner, repo, prNumber, reason: `could not verify the session's effect: ${reason || 'unknown reason'}`, kind: SESSION_EFFECT_UNVERIFIED_DRAFT_KIND });
  else await ensurePullRequestIsReady({ owner, repo, prNumber, $, log, reason: 'restoring its pre-run state', force: true });
  try {
    const { ok, stderr } = (await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: buildSessionEffectUnverifiedComment({ reason, keptDraft }) })) || {};
    if (!ok) await log(`  ⚠️  Could not post the unverified-session notice: ${stderr || 'unknown error'}`, { level: 'warning' });
  } catch (error) {
    await log(`  ⚠️  Could not post the unverified-session notice: ${error.message}`, { level: 'warning' });
  }
  return { noChanges: false, unmeasured: true, reason: reason || null, keepsDraft: true, exitCode: 0 };
};

/**
 * Called when the run ends: a later session (watch, auto-restart) may have done
 * the work after all, and a merged pull request is a finished task.
 *
 * @returns {Promise<{noChanges: true, reason: string}|null>} null when the run may exit 0
 */
export const reevaluateRunWithoutChanges = async ({ log = noopLog } = {}) => {
  if (!verdict?.noChanges) return null;
  const { owner, repo, prNumber, issueNumber } = verdict;
  // Issue #3552: idempotent, so a caller's already wrapped `$` is not wrapped twice.
  const $ = wrapDollarWithGhRetry(verdict.$);
  try {
    const view = await $(QUIET)`gh pr view ${prNumber} --repo ${owner}/${repo} --json state`;
    const state = view?.code === 0 && JSON.parse(view.stdout.toString()).state;
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(state)) throw new Error('Unknown PR state');
    if (state === 'MERGED') {
      await log(`  ℹ️  PR #${prNumber} was merged during the run`, { verbose: true });
      verdict = null;
      return null;
    }
  } catch {
    await log('Could not verify final PR state. Skipping the no-changes verdict.', { level: 'warning' });
    verdict = null;
    return null;
  }
  const outcome = await evaluateSessionChanges({ owner, repo, prNumber, issueNumber, $, log });
  if (!outcome.noChanges) {
    verdict = null;
    return null;
  }
  if (run && !run.state.notified) {
    await log(`\n⚠️  Finished without changes: ${outcome.reason}`, { level: 'warning' });
    await publishNoChanges(verdict, log);
  }
  return { noChanges: true, reason: outcome.reason };
};

export default { buildFinishedWithoutChangesComment, buildSessionEffectUnverifiedComment, captureSessionChangeBaseline, evaluateSessionChanges, EXIT_CODE_SOLVE_NO_CHANGES, extractFormalAiTerminalState, isFormalAiNonExecutedState, isSolverCommit, NO_SESSION_CHANGES_DRAFT_KIND, reevaluateRunWithoutChanges, reportSessionWithoutChanges, resetSessionChanges, SESSION_EFFECT_UNVERIFIED_DRAFT_KIND };
