import { commentUrlFor } from '../../git-hosting/hosts.mjs';
import { withLaunchConfirmation } from '../../../recovery/tool-start.mjs';
import { toolMemoryReport, monitorOwnsInterruption } from './memory-interruption.mjs';
import { emitSolveProgress } from './progress.mjs';
import { pullUrlFor as hostingPullUrl } from '../../git-hosting/context.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { promptText, localizePromptConstant } from '../../prompts/prompt-text.mjs';
/** Bounded, observable in-process SIGKILL recovery (#2408, #2498). */
import { captureAttemptLog, uploadAttemptLog } from '../../../recovery/attempt-log.mjs';
import { prepareRecoveryWorkspace } from '../../../recovery/workspace.mjs';
import { attachIntermediateSessionLog } from '../../sessions/kill/recovery.mjs';
import { resolveOnSessionKillPolicy, resolveSessionKillResumeAttempts, pickSessionKillResumeDelayMs } from '../../sessions/kill/policy.mjs';
import { postTrackedComment, SOLUTION_DRAFT_LOG_MARKER, RECOVERY_LIFECYCLE_MARKER } from '../../github/comments/tool-comments.mjs';
import { RECOVERY_HEARTBEAT_MS, recoveryLogLine, formatRecoveryLifecycle } from '../../sessions/recovery-lifecycle.mjs';

/** 128 + SIGKILL(9); this exit code alone does not establish an OOM cause. */
export const SIGKILL_EXIT_CODE = 137;
export const TOOL_KILL_RESUME_FEEDBACK = promptText('prompt.templates.solve-tool-kill-resume.TOOL_KILL_RESUME_FEEDBACK.text1', {}, { locale: 'en' });

export function isToolProcessKilled(toolResult) {
  if (!toolResult || toolResult.success || toolResult.limitReached) return false;
  const exitCode = toolResult.exitCode ?? toolResult.errorInfo?.exitCode ?? null;
  return Number(exitCode) === SIGKILL_EXIT_CODE || toolResult.signal === 'SIGKILL' || toolResult.errorInfo?.signal === 'SIGKILL';
}

export function buildToolKillWarningComment({ tool = 'claude', sessionId = null, attempt = 1, maxAttempts = 1, resuming = true, delayMs = 0 } = {}) {
  const toolName = String(tool || 'claude').toUpperCase();
  const lines = [resuming ? '## ⚠️ Working process killed (SIGKILL, exit code 137)' : '## ❌ Working process stopped (SIGKILL, exit code 137)', '', `The ${toolName} process was killed. SIGKILL alone does not establish the cause; out-of-memory termination is one possibility.`, ''];
  if (resuming) {
    lines.push(`Hive Mind scheduled attempt ${attempt}/${maxAttempts}, ${sessionId ? `automatically resuming the same ${toolName} session \`${sessionId}\`` : `restarting ${toolName}`} in the same working directory after ${Math.round(delayMs / 1000)} seconds. Launch, activity and outcome are pending.`);
  } else {
    lines.push(`The automatic recovery budget (${maxAttempts}) is spent, so the work stops here. No further retry is scheduled. Raise \`--session-kill-resume-attempts\` or reduce the memory the build needs, then re-run the command.`);
  }
  lines.push('', RECOVERY_LIFECYCLE_MARKER);
  return lines.join('\n');
}

/**
 * Every attempt has a scheduled, launching and terminal record in the solve
 * log (also captured by start-command). The monitor consumes these records to
 * update Telegram and the same GitHub comment. A heartbeat confirms only that
 * the retry is still awaiting its result, never that it made task progress.
 * Timers are cleared and pending publications drained before returning.
 *
 * Issue #2498: `isWorkDone` (e.g. "is the pull request merged?") is checked
 * before an attempt is scheduled and again after the delay. Once the work is
 * done nothing is retried, and a scheduled attempt is recorded as cancelled;
 * `workDone: true` tells the caller to finish instead of reporting a failure.
 */
export async function resumeAfterToolKill({ toolResult, attemptsUsed = 0, argv = {}, runIteration, env = process.env, $ = null, owner = null, repo = null, prNumber = null, log = async () => {}, postComment = postTrackedComment, sleep = interruptibleDelay, random, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval, isWorkDone = null, tempDir = null, getLogFile = () => null, logStart = 0, attachLog = null } = {}) {
  let result = toolResult;
  let used = attemptsUsed;
  let resumed = false;
  let commentId = null;
  let restart = null;
  const workDone = async () => {
    if (typeof isWorkDone !== 'function') return false;
    try {
      return (await isWorkDone()) === true;
    } catch (error) {
      await log(`   ⚠️  Could not check whether the work is already done: ${error?.message || error}`);
      return false;
    }
  };
  const WORK_DONE_REASON = 'the pull request is already merged, so the work is complete';
  const maxAttempts = resolveSessionKillResumeAttempts({ argv, env });
  let memory;
  const announce = async body => {
    if (memory) return;
    if (!$ || !owner || !repo || !prNumber) return;
    try {
      const posted = await postComment({ $, owner, repo, targetNumber: prNumber, body, commentId });
      if (posted?.ok === false) throw new Error(posted.stderr?.toString() || 'GitHub comment publication failed');
      if (posted?.commentId) commentId = posted.commentId;
    } catch (error) {
      await log(`   ⚠️  Could not publish recovery status: ${error?.message || error}`);
    }
  };

  while (isToolProcessKilled(result)) {
    const sessionId = result.sessionId || null;
    if (await workDone()) {
      // Nothing was scheduled or announced, so no lifecycle record is written:
      // the monitor must not open a recovery comment after the merge.
      await log(`ℹ️ Working process killed, but ${WORK_DONE_REASON}. No recovery is needed.`);
      return { toolResult: result, attemptsUsed: used, resumed, workDone: true };
    }
    const enabled = resolveOnSessionKillPolicy({ argv, env }) === 'resume';
    const target = $ && owner && repo && prNumber ? hostingPullUrl(owner, repo, prNumber) : null;
    memory = toolMemoryReport({ result, used, maxAttempts, at: new Date(now()).toISOString(), target, managed: monitorOwnsInterruption(result, env), attach: !!(argv.attachLogs || argv['attach-logs']), post: postComment === postTrackedComment ? undefined : (body, id) => postComment({ $, owner, repo, targetNumber: prNumber, body, commentId: id }) });
    if (memory) {
      memory.item.stopped = !enabled || used >= maxAttempts || typeof runIteration !== 'function';
      await memory.send();
    }
    if (!enabled) break;
    if (used >= maxAttempts || typeof runIteration !== 'function') {
      const reason = used >= maxAttempts ? `automatic recovery budget ${used}/${maxAttempts} is spent` : 'no retry execution callback is available';
      await log(`⚠️ Working process killed; ${reason}. No further retry is scheduled.`);
      if (!resumed) await log(recoveryLogLine({ kind: 'tool', phase: 'failed', attempt: Math.max(1, used), exitCode: SIGKILL_EXIT_CODE, reason, at: new Date(now()).toISOString() }));
      if (maxAttempts > 0) await announce(typeof runIteration === 'function' ? [restart, buildToolKillWarningComment({ tool: argv.tool, sessionId, attempt: used, maxAttempts, resuming: false })].filter(Boolean).join('\n\n') : `## ❌ Recovery attempt could not start\n\n${reason}. No further retry is scheduled.`);
      break;
    }
    commentId = null;
    used++;
    const interrupted = (argv.attachLogs || argv['attach-logs']) && attachLog ? await captureAttemptLog(getLogFile(), logStart) : null;
    const delayMs = pickSessionKillResumeDelayMs({ argv, env, random });
    const startedAt = new Date(now()).toISOString();
    restart = null;
    const record = async (phase, fields = {}) => {
      const event = { kind: 'tool', restart, phase, attempt: used, startedAt, sessionName: sessionId, at: new Date(now()).toISOString(), ...fields };
      if (memory) {
        event.memory = { kills: memory.item.kills, delta: memory.item.delta, observedAt: memory.item.observedAt, confirmedAt: memory.item.startedAt };
        if (['completed', 'cancelled', 'failed'].includes(phase)) {
          if (memory.item.startedAt) memory.item.outcome = phase === 'completed' ? 'tool completed successfully' : 'tool attempt failed';
          else memory.item.stopped = true;
        }
        await memory.send();
      }
      await announce([RECOVERY_LIFECYCLE_MARKER, event.restart, formatRecoveryLifecycle(event)].filter(Boolean).join('\n'));
      if (commentId) event.commentUrl = commentUrlFor(target, commentId);
      await log(recoveryLogLine(event));
    };
    await announce(buildToolKillWarningComment({ tool: argv.tool, sessionId, attempt: used, maxAttempts, delayMs }));
    if (memory) await record('waiting', { delayMs });
    else await log(recoveryLogLine({ kind: 'tool', phase: 'waiting', attempt: used, startedAt, delayMs, at: startedAt, ...(commentId ? { commentUrl: commentUrlFor(target, commentId) } : {}) }));
    if (delayMs > 0) {
      emitSolveProgress({ phase: 'sleeping', provider: argv.tool, reason: 'recovery-backoff', since: startedAt, nextCheck: new Date(Date.parse(startedAt) + delayMs).toISOString() });
      await log(`   ⏳ Waiting ${Math.round(delayMs / 1000)}s before resuming to spread recovery launches.`);
      await sleep(delayMs);
    }
    if (await workDone()) {
      await record('cancelled', { reason: WORK_DONE_REASON });
      await log(`Recovery attempt ${used}/${maxAttempts} cancelled: ${WORK_DONE_REASON}.`);
      return { toolResult: result, attemptsUsed: used, resumed, workDone: true };
    }
    // Do not stall launch on a Gist request. Join it before the final edit.
    const trace = memory && interrupted && !env.HIVE_MIND_PARENT_SESSION_ID ? attachIntermediateSessionLog({ attachLogs: true, logPath: interrupted.path, pullRequestUrl: target, attachOptions: { memoryAttachment: true }, attachLog: options => uploadAttemptLog(interrupted, options, attachLog) }) : null;
    let timer = null;
    let heartbeat = Promise.resolve();
    try {
      if (tempDir) await prepareRecoveryWorkspace(tempDir, log);
      if (interrupted && !memory) {
        await attachIntermediateSessionLog({
          attachLogs: true,
          logPath: interrupted.path,
          pullRequestUrl: hostingPullUrl(owner, repo, prNumber),
          customTitle: `⚠️ ${SOLUTION_DRAFT_LOG_MARKER} — SIGKILL, exit 137, recovery ${used}/${maxAttempts}`,
          attachOptions: { monitoringContinues: true },
          attachLog: options => uploadAttemptLog(interrupted, options, attachLog),
          verbose: argv.verbose,
        });
      }
      restart = `⚠️ Working session restarted automatically after SIGKILL (exit 137, recovery ${used}/${maxAttempts}).`;
      emitSolveProgress({ phase: 'resuming', provider: argv.tool, reason: 'tool-recovery' });
      await record('launching');
      if ((argv.attachLogs || argv['attach-logs']) && attachLog) logStart = (await captureAttemptLog(getLogFile()))?.end ?? null;
      timer = setIntervalFn(() => {
        // Serialize slow publications; do not leave rejected timer promises.
        heartbeat = heartbeat.then(() => record('running')).catch(error => log(`Recovery heartbeat failed: ${error?.message || error}`));
      }, RECOVERY_HEARTBEAT_MS);
      timer?.unref?.();
      emitSolveProgress({ phase: 'executing', provider: argv.tool, since: new Date(now()).toISOString() });
      const run = () => runIteration({ argv: sessionId ? { ...argv, resume: sessionId } : argv, feedbackLines: [localizePromptConstant(TOOL_KILL_RESUME_FEEDBACK)] });
      result = memory
        ? await withLaunchConfirmation(async () => {
            memory.item.startedAt = new Date(now()).toISOString();
            await record('running');
          }, run)
        : await run();
      resumed = true;
    } catch (error) {
      // A refused preflight never started a process with its own exit code.
      const exitCode = restart ? 1 : null;
      result = { success: false, sessionId, exitCode, errorInfo: { message: error?.message || String(error), exitCode } };
    } finally {
      if (timer !== null) clearIntervalFn(timer);
      await heartbeat;
    }
    const exitCode = result?.exitCode ?? result?.errorInfo?.exitCode ?? (isToolProcessKilled(result) ? SIGKILL_EXIT_CODE : result?.success ? 0 : null);
    const reason = result?.errorInfo?.message || result?.message || result?.error || (result?.limitReached ? 'usage limit reached' : null);
    await record(result?.success ? 'completed' : 'failed', { exitCode, reason });
    if (trace) {
      const upload = await trace;
      memory.item.attachment = upload.uploaded ? 'published' : 'unavailable';
      memory.item.links = upload.links;
      await memory.send();
    }
    await log(`Recovery attempt ${used}/${maxAttempts} ${result?.success ? 'finished successfully' : 'failed'} (exit ${exitCode ?? 'unknown'})${reason ? `: ${String(reason).slice(0, 500)}` : ''}.`);
  }
  return { toolResult: result, attemptsUsed: used, resumed, workDone: false };
}

export default { SIGKILL_EXIT_CODE, TOOL_KILL_RESUME_FEEDBACK, isToolProcessKilled, buildToolKillWarningComment, resumeAfterToolKill };
