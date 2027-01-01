import { stopCode } from '../../sessions/stop-outcome.mjs';
import { parseSolveProgressEvent } from '../solve/progress-event.mjs';
import { launchSignature } from './launch-failure.mjs';
import { hasKills, hasMainOom, infrastructureCause } from '../../../recovery/oom.mjs';
import { historyFailure } from '../../../codex-state/failure.mjs';
import { isQuotedMemoryReason, readExitMarkers } from '../../runtime/child-exit.mjs';

const isLive = attempt => ['executing', 'running', 'launching', 'paused', 'queued', 'pending'].includes(attempt?.status);
export function stoppedAttempt(attempt) {
  if (!attempt || isLive(attempt) || hasMainOom(attempt)) return false;
  // A cgroup flag can describe an earlier child. A confirmed interrupt in
  // this attempt's own log takes precedence unless the main process OOMed.
  if (/^stopped by (?:user|operator|request)\b/i.test(attempt.exitReason || '')) return true;
  if (attempt.oomKilled && !attempt.stopConfirmed) return false;
  return attempt.status === 'stopped' || Boolean((attempt.stopConfirmed || attempt.stopDeliveredAt) && [130, 137, 143].includes(attempt.exitCode));
}
// A cgroup counter records an observation. A later watch or terminal
// decision means the solver outlived the child interruption.
export function attemptInterruption(text, attempt = {}) {
  const start = new Date(attempt.startedAt ?? attempt.startTime ?? 0).getTime();
  const end = new Date(attempt.finishedAt ?? attempt.endTime ?? 8640000000000000).getTime();
  const relevant = event => event && Date.parse(event.at) >= start && Date.parse(event.at) <= end;
  let latest = relevant(attempt.solveDecision) ? { ...attempt.solveDecision, phase: 'finished' } : null;
  let child = null;
  let blocker;
  for (const line of text.split('\n')) {
    if (line.length > 4096) continue;
    if (line.includes('with exit code ') || line.includes('Automation stopped [')) {
      const time = /^\[?(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line)?.[1];
      if (time && !relevant({ at: time })) continue;
      child = readExitMarkers(line).child || child;
      blocker = stopCode(line) || blocker;
    }
    if (!line.includes('[HIVE-MIND SOLVE]')) continue;
    const event = parseSolveProgressEvent(line);
    if (!relevant(event)) continue;
    if (!latest || Date.parse(event.at) > Date.parse(latest.at)) latest = event;
    if (['watch', 'executing', 'resuming', 'verifying', 'finished'].includes(event.phase)) child = null;
  }
  const reason = latest?.mergeStop || latest?.reason || blocker;
  const mergeStop = (blocker === reason || (latest?.phase === 'finished' && ['stopped', 'incomplete', 'held'].includes(latest.decision))) && ['merge_prerequisite', 'merge_prerequisite_unverified'].includes(reason);
  return { child: latest?.phase === 'finished' ? null : child, mergeStop: mergeStop ? reason.replaceAll('_', '-') : null };
}
export function memoryFailure(attempt) {
  if (attempt?.exitCode === 0) return false;
  if (infrastructureCause(attempt)) return false;
  if (stoppedAttempt(attempt)) return false;
  if (hasMainOom(attempt)) return true;
  if (attempt?.oomKilled === true || hasKills(attempt?.cgroupMemory)) return attempt.exitCode === 137;
  return attempt?.exitCode !== 0 && !isQuotedMemoryReason(attempt?.memoryExhaustedReason) && (attempt?.memoryExhausted === true || /^memory-exhaustion\b/.test(attempt?.exitReason || ''));
}

const solverLogPrefix = /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[(?:INFO|ERROR|WARNING|WARN)\] /;
const dockerLogPrefix = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;
const dirtyCheckout = /^Repository has uncommitted changes after clone(?:$|:| \(.+\)$)/;
const restartLimit = /^Auto-restart limit reached after \d+ iterations? - the blocker was never resolved\.$/;
export const emptyRepositoryFailure = /^(?:Repository setup failed - empty repository(?: \(HTTP 403: Empty repositories cannot be forked\))?|Repository setup failed - no initial commit|Empty repository auto-initialization failed|Empty repository detected - use --auto-init-repository to initialize)$/i;
const maxOutputTokens = 'Incomplete response returned, reason: max_output_tokens';
const stoppedToolSession = /^❌ The AI session failed and (?:`--[\w-]+`|the automation) stopped \(tool_failure\)\.$/;
const subscriptionMarker = '⚠️ SUBSCRIPTION/ACCESS UNAVAILABLE';
const subscriptionStopped = /^[A-Z][A-Z0-9_-]* stopped: .+\[([a-z0-9_]+)\]/u;
const codexUpdateWarning = /^(?:🔄 )?⚠️\s+Could not update codex(?::|$)/u;
const invalidModelVerdict = /^(?:Invalid model name(?:$|:)|Unrecognized model:|Model "[^"]+"(?: \([^)]+\))? is not in the .+catalogue)/u;
const sanitizationMessage = 'Sanitization failed; output was blocked.';
const sanitizationVerdict = /^(?:[A-Z][A-Z0-9_-]* execution failed with )?Sanitization failed; output was blocked\.$/u;
const stripLogPrefix = line => line.replace(dockerLogPrefix, '').replace(solverLogPrefix, '').trimEnd();

// The legacy fork handler emitted this exact verdict only for GitHub's
// explicit empty-fork 403. Direct checkout failures have a different cause.
export function emptyRepositoryStop(text) {
  const denied = text.split('\n').some(line => stripLogPrefix(line).startsWith('❌ Repository setup failed - empty repository'));
  return { reason: denied ? 'empty_fork_403' : 'repository_empty' };
}

export function hasCodexUpdateFailure(text) {
  return text.split('\n').some(line => codexUpdateWarning.test(stripLogPrefix(line)));
}
const terminalSignatures = new Map([
  ['Auto-restart limit reached', 'auto-restart-limit'],
  ['No progress between sessions', 'no-progress'],
  ['Same CI failure repeated', 'same-ci-failure'],
  ['Authentication error', 'authentication'],
  ['Permission check failed', 'repository-permission'],
]);

function solveFailureSignature(text) {
  let signature;
  let subscriptionSignature;
  let invalidModel = false;
  let executionError;
  let outputLimitReported = false;
  let expectToolFailureDetail = false;
  for (const raw of text.split('\n')) {
    const line = stripLogPrefix(raw);
    if (expectToolFailureDetail && line === `   ${maxOutputTokens}`) outputLimitReported = true;
    const sanitizationDetail = expectToolFailureDetail && line === `   ${sanitizationMessage}`;
    expectToolFailureDetail = false;
    const normalized = line.startsWith('❌ ') ? line.slice('❌ '.length) : line;
    const stoppedMatch = subscriptionStopped.exec(normalized);
    if (stoppedMatch) {
      subscriptionSignature = `subscription-${stoppedMatch[1].replaceAll('_', '-')}`;
    } else if (normalized.includes(subscriptionMarker)) {
      const codeMatch = /\[([a-z0-9_]+)\]/u.exec(normalized);
      subscriptionSignature = codeMatch ? `subscription-${codeMatch[1].replaceAll('_', '-')}` : subscriptionSignature || 'subscription-access-unavailable';
    }
    if (line.startsWith('Error executing command: ') || line.startsWith('Error: ')) {
      const message = line.replace(/^Error(?: executing command)?: /, '');
      executionError = dirtyCheckout.test(message) ? 'checkout-dirty' : emptyRepositoryFailure.test(message) ? 'repository-empty' : undefined;
      continue;
    }
    if (line.startsWith('🩹 PR #') && line.endsWith('run end (AI session failed (tool_failure))')) {
      outputLimitReported = line.includes(`working session (${maxOutputTokens});`);
      continue;
    }
    if (sanitizationDetail || sanitizationVerdict.test(normalized)) {
      signature = 'tool-sanitization';
      continue;
    }
    if (!line.startsWith('❌ ')) continue;
    const verdict = line.slice('❌ '.length);
    if (invalidModelVerdict.test(verdict)) invalidModel = true;
    // task wraps the child solve invocation. Its exit line adds no cause.
    if (/^Error: solve exited with code \d+$/.test(verdict)) continue;
    if (signature === 'tool-sanitization' && (stoppedToolSession.test(line) || verdict === 'AI session failed (tool_failure)')) continue;
    signature = terminalSignatures.get(verdict);
    if (restartLimit.test(verdict)) signature = 'auto-restart-limit';
    else if (verdict.startsWith('Repository setup failed - network error during ')) {
      if (verdict.endsWith('[TLS interruption]')) signature = 'repository-tls';
      else if (verdict.endsWith('[early EOF]')) signature = 'repository-early-eof';
      else if (verdict.endsWith('[invalid index-pack output]')) signature = 'repository-invalid-index-pack';
      else if (verdict.endsWith('[incomplete clone]')) signature = 'repository-incomplete';
      else signature = 'repository-network';
    } else if (verdict.startsWith('Repository setup failed - clone')) signature = 'repository-clone';
    else if (emptyRepositoryFailure.test(verdict)) signature = 'repository-empty';
    else if (verdict === 'Error occurred') signature = executionError;
    else if (verdict === 'AI session failed (tool_failure)') signature = outputLimitReported ? 'codex-max-output-tokens' : 'tool-failure';
    else if (verdict === `CODEX execution failed with ${maxOutputTokens}`) signature = 'codex-max-output-tokens';
    else if (verdict.startsWith('CODEX execution failed with This content was flagged for possible cybersecurity risk.')) signature = 'tool-content-policy';
    executionError = undefined;
    outputLimitReported = false;
    expectToolFailureDetail = stoppedToolSession.test(line);
  }
  if (invalidModel) return 'invalid-model';
  return signature ?? subscriptionSignature ?? (hasCodexUpdateFailure(text) ? 'codex-update-failed' : undefined);
}

/** Classify a bounded log excerpt from a single completed attempt. */
export function classifyTaskFailure(attempt, text = '') {
  if (isLive(attempt)) return undefined;
  if (stoppedAttempt(attempt)) return 'operator-stop';
  const interruption = infrastructureCause(attempt);
  if (interruption) return interruption;
  const launch = launchSignature(attempt);
  if (launch) return launch;
  if (!(attempt.exitCode > 0)) return undefined;
  if (attempt.exitCode === 127 && /^\s*\/[\w-]+\s/.test(attempt.command || '')) return 'alias-127';
  if (hasMainOom(attempt)) return 'cgroup-oom';
  const { interrupt } = readExitMarkers(text);
  const { child, mergeStop } = attemptInterruption(text, attempt);
  if (mergeStop) return mergeStop;
  if (interrupt && !attempt.exitEvidence?.mainOom) return 'operator-stop';
  if (/no rollout found for thread id/i.test(text)) return 'codex-no-rollout';
  if (text.includes('Result event received') && text.includes('Stream timeout') && text.includes('failed with exit code 143')) return 'stream-close-timeout';
  const memoryExhausted = memoryFailure(attempt);
  if (child?.code === 137 && (memoryExhausted || attempt.oomKilled || hasKills(attempt.cgroupMemory) || /oom_kill=[1-9]|OOM killer has killed [1-9]|"oomKills":\s*[1-9]/.test(text))) return child.tool.toLowerCase().replaceAll(' ', '-') + '-oom';
  if (memoryExhausted) return attempt.oomKilled || attempt.cgroupMemory?.oomKills || attempt.exitEvidence?.mainOom ? 'cgroup-oom' : 'memory-exhaustion';
  if (attempt.exitCode === 1 && /^(?:\S+Z )?(?:\[[^\]]+\] \[STDERR\] )?fatal: Unable to create '[^'\n]*\/index\.lock': File exists\./m.test(text)) return 'git-index-lock';
  return attempt.exitCode === 1 ? (historyFailure(text) ?? solveFailureSignature(text)) : undefined;
}
