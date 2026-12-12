const solverLogPrefix = /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[(?:INFO|ERROR|WARNING|WARN)\] /;
const dockerLogPrefix = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;
const dirtyCheckout = /^Repository has uncommitted changes after clone(?:$|:| \(.+\)$)/;
const restartLimit = /^Auto-restart limit reached after \d+ iterations? - the blocker was never resolved\.$/;
export const emptyRepositoryFailure = /^(?:Repository setup failed - empty repository|Empty repository auto-initialization failed|Empty repository detected - use --auto-init-repository to initialize)$/i;
const maxOutputTokens = 'Incomplete response returned, reason: max_output_tokens';
const stoppedToolSession = /^❌ The AI session failed and (?:`--[\w-]+`|the automation) stopped \(tool_failure\)\.$/;
const terminalSignatures = new Map([
  ['Auto-restart limit reached', 'auto-restart-limit'],
  ['No progress between sessions', 'no-progress'],
  ['Same CI failure repeated', 'same-ci-failure'],
  ['Authentication error', 'authentication'],
  ['Permission check failed', 'repository-permission'],
]);

function solveFailureSignature(text) {
  let signature;
  let executionError;
  let outputLimitReported = false;
  let expectToolFailureDetail = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(dockerLogPrefix, '').replace(solverLogPrefix, '').trimEnd();
    if (expectToolFailureDetail && line === `   ${maxOutputTokens}`) outputLimitReported = true;
    expectToolFailureDetail = false;
    if (line.startsWith('Error executing command: ') || line.startsWith('Error: ')) {
      const message = line.replace(/^Error(?: executing command)?: /, '');
      executionError = dirtyCheckout.test(message) ? 'checkout-dirty' : emptyRepositoryFailure.test(message) ? 'repository-empty' : undefined;
      continue;
    }
    if (line.startsWith('🩹 PR #') && line.endsWith('run end (AI session failed (tool_failure))')) {
      outputLimitReported = line.includes(`working session (${maxOutputTokens});`);
      continue;
    }
    if (!line.startsWith('❌ ')) continue;
    const verdict = line.slice('❌ '.length);
    // task wraps the child solve invocation. Its exit line adds no cause.
    if (/^Error: solve exited with code \d+$/.test(verdict)) continue;
    signature = terminalSignatures.get(verdict);
    if (restartLimit.test(verdict)) signature = 'auto-restart-limit';
    else if (emptyRepositoryFailure.test(verdict)) signature = 'repository-empty';
    else if (verdict === 'Error occurred') signature = executionError;
    else if (verdict === 'AI session failed (tool_failure)') signature = outputLimitReported ? 'codex-max-output-tokens' : 'tool-failure';
    else if (verdict === `CODEX execution failed with ${maxOutputTokens}`) signature = 'codex-max-output-tokens';
    else if (verdict.startsWith('CODEX execution failed with This content was flagged for possible cybersecurity risk.')) signature = 'tool-content-policy';
    executionError = undefined;
    outputLimitReported = false;
    expectToolFailureDetail = stoppedToolSession.test(line);
  }
  return signature;
}

const oomText = /oom_kill=[1-9]|OOM killer has killed [1-9]|"oomKills":\s*[1-9]/;
const childToolExit = /\b(Claude|Codex|Agent|OpenCode|Gemini) (?:exited|command failed) with exit code (\d{1,3})\b(?: \((SIG[A-Z\d]{2,10})\))?/g;
// Operator stops, as written by solve's interrupt handler and by the bot.
const interruptLine = /^(?:\S+Z\s+)?(?:⚠️\s+Session interrupted by user \(CTRL\+C\)|🛑 Stopped by operator \(CTRL\+C or \/stop\))/mu;
// A `[HIVE-MIND RECOVERY] {…"phase":"stopped"…"reason":"stopped-by-user"…}` line.
// Checked per line with plain substring tests: a regex with two `[^\n]*` runs
// backtracks polynomially on long lines (CodeQL js/polynomial-redos).
const RECOVERY_LINE_PREFIX = '[HIVE-MIND RECOVERY] {';
const hasRecoveryStopLine = text => {
  for (let start = String(text).indexOf(RECOVERY_LINE_PREFIX); start !== -1; start = text.indexOf(RECOVERY_LINE_PREFIX, start + 1)) {
    if (start > 0 && text[start - 1] !== '\n') continue;
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? text.length : end);
    const phaseAt = line.indexOf('"phase":"stopped"');
    if (phaseAt !== -1 && line.indexOf('"reason":"stopped-by-user"', phaseAt) !== -1) return true;
  }
  return false;
};

/**
 * The last AI tool exit the solver logged, such as `Claude command failed with
 * exit code 137 (SIGKILL)`. solve reports that child as its own exit 1.
 * Pass `exitCode` to find the last exit with that code.
 */
export function findChildToolExit(text = '', { exitCode } = {}) {
  let found;
  for (const [, tool, code, signal] of text.matchAll(childToolExit)) {
    if (exitCode === undefined || Number(code) === exitCode) found = { tool: tool.toLowerCase(), exitCode: Number(code), ...(signal ? { signal } : {}) };
  }
  return found;
}

const timeOf = value => (typeof value === 'string' ? Date.parse(value) : NaN);

/** Whether start-command or Hive Mind recorded an operator stop for this attempt. */
export function recordedUserStop(attempt) {
  if (attempt?.stopRequestedByUser === true) return true;
  const requestedAt = timeOf(attempt?.options?.stopRequestedAt);
  if (!Number.isFinite(requestedAt)) return false;
  // A stop requested after the attempt had already ended did not end it.
  const endedAt = timeOf(attempt.endTime ?? attempt.finishedAt);
  return !Number.isFinite(endedAt) || endedAt >= requestedAt;
}

/** Whether the attempt's own log shows that an operator stopped it. */
export function loggedUserStop(attempt, text = '') {
  if (typeof text === 'string' && hasRecoveryStopLine(text)) return true;
  return (attempt?.exitCode === null || [130, 137, 143].includes(attempt?.exitCode)) && interruptLine.test(text);
}

export const isUserStopped = (attempt, text) => recordedUserStop(attempt) || loggedUserStop(attempt, text);

const memoryEvidence = (attempt, text) => attempt.oomKilled === true || attempt.memoryExhausted === true || attempt.cgroupMemory?.oomKills > 0 || oomText.test(text);

/** Classify a bounded log excerpt from a single completed attempt. */
export function classifyTaskFailure(attempt, text = '') {
  // #4261: an operator stop is not a failure, even after an earlier child OOM.
  if (!(attempt.exitCode > 0) || isUserStopped(attempt, text)) return undefined;
  if (attempt.exitCode === 127 && /^\s*\/[\w-]+\s/.test(attempt.command || '')) return 'alias-127';
  if (/no rollout found for thread id/i.test(text)) return 'codex-no-rollout';
  if (text.includes('Result event received') && text.includes('Stream timeout') && text.includes('failed with exit code 143')) return 'stream-close-timeout';
  const memoryExhausted = attempt.oomKilled === true || attempt.memoryExhausted === true;
  // #4052 named Codex OOM kills. #4261: Claude and Agent runs die the same way.
  const killedChild = findChildToolExit(text, { exitCode: 137 });
  if (killedChild && memoryEvidence(attempt, text)) return `${killedChild.tool}-oom`;
  const exitEvidence = attempt.exitEvidence ?? attempt.options?.exitEvidence;
  // start-command keeps a Docker daemon restart, which also exits 137, apart from OOM.
  const daemonRestart = exitEvidence?.daemonRestart === true && exitEvidence.mainOom !== true;
  if (attempt.exitCode === 137 && !daemonRestart && (exitEvidence?.mainOom === true || memoryEvidence(attempt, text))) return 'container-oom';
  return attempt.exitCode === 1 && !memoryExhausted ? solveFailureSignature(text) : undefined;
}
