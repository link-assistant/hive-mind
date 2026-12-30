/** Shared attempt record for Hive Mind drafts and their workflow callers. */
import { isSolverBookkeepingFile } from '../../../agents/ai-tool-scratch.mjs';
import { draftPlannerStop } from '../../../formal-ai/draft-session.mjs';
import { EXIT_CODE_SOLVE_NO_CHANGES } from '../../../cli/solve/exit-codes.mjs';

export const OUTCOME_SCHEMA = 'hive-mind/formal-ai-draft-outcome/v1';
export const OUTCOME_FILE = 'formal-ai-draft-outcome.json';
export const OUTCOME_ANNOTATION = 'Formal AI draft outcome';
export const FINAL_OUTCOME_ANNOTATION = 'Formal AI draft outcome (evidence recorded)';

const PRIMARY = {
  no_requested_implementation: 'No requested implementation was produced',
  implementation_present: 'Implementation changes are present for review',
  verified_noop: 'Verified already-correct continuation',
  missing_evidence: 'Evidence required by the task is missing',
  unsupported_task: 'The solver cannot perform the requested task',
  incorrect_implementation: 'The implementation failed verification',
  compiler_failure: 'Compilation failed',
  tool_runtime_failure: 'The solver tool or runtime failed',
  infrastructure_failure: 'The workflow infrastructure failed',
  deferred_before_effects: 'Deferred before effects while required CI is pending',
  unverified_effect: 'The requested effect could not be verified',
  unknown_failure: 'The process failed without a classified task outcome',
};

const pendingStatuses = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
const commit = value => /^[a-f0-9]{40}$/i.test(value ?? '');
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

const pendingPrerequisite = item => {
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/u.test(item?.path ?? '') || item.conclusion !== null) return false;
  return item.status === 'missing' || (positiveInteger(item.run) && positiveInteger(item.attempt) && pendingStatuses.has(item.status));
};

/** Formal AI #1485 receipts carry pre-effect proof and no execution credit. */
export function deferredPrerequisites(receipt) {
  if (receipt?.schema !== 'formal-ai-hive-client-outcome/v1' || receipt.state !== 'deferred-before-effects' || receipt.effects?.claimed !== false || receipt.executionCredit !== 0 || receipt.authorshipCredit !== 0) return null;
  if (!Array.isArray(receipt.prerequisites) || receipt.prerequisites.length === 0 || !receipt.prerequisites.every(pendingPrerequisite)) return null;
  return receipt.prerequisites.map(({ run, attempt, status, path }) => ({ run: run ?? null, attempt: attempt ?? null, status, path }));
}

/** File inventory for a draft PR. Null means that the diff was not observed. */
export function draftChangeEvidence(files) {
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !file) || new Set(files).size !== files.length) return null;
  const relevant = files.filter(file => !isSolverBookkeepingFile(file) && !/(?:^|\/)(?:\.gitkeep|\.keep|\.hive-mind|ci-logs|session-logs|formal-ai-draft-logs)(?:\/|$)/i.test(file) && !/(?:\.log(?:\.(?:gz|zip|xz|zst))?|(?:^|\/)(?:formal-ai-draft-outcome|session-metadata|metadata)\.json)$/i.test(file));
  return relevant.length ? 'implementation_diff' : files.length ? 'diagnostics_only' : 'empty_diff';
}

/** Read the known solver verdicts and publication signals from older images. */
export function observeLegacyDraftLog(text = '') {
  let terminalState = null;
  let noChange = false;
  let failure = null;
  let solveVersion = null;
  let backendVersion = null;
  let formalAiWrapperVersion = null;
  let toolVersion = null;
  let httpStatus = null;
  const failedDestinations = new Set();
  let publication = 'not_observed';

  for (const line of text.split('\n')) {
    const message = line.replace(/^\[[^\]]*\] \[[A-Z]+\] /, '').trim();
    const version = /^(?:🚀 solve v|📦 Formal AI wrapper version: |📦 agent CLI version: )([\w.+-]{1,60})$/u.exec(message)?.[1];
    if (version) {
      if (message.startsWith('🚀')) solveVersion = version;
      else if (message.startsWith('📦 Formal AI')) formalAiWrapperVersion = version;
      else toolVersion = version;
    }
    backendVersion = /^🧠 Formal AI: (?:reusing [^;]+; )?serving backend (?:changed to )?([\w.+-]{1,60})(?: at |$)/u.exec(message)?.[1] ?? backendVersion;
    if (/^⚠️\s+Finished without changes(?::|$)/u.test(message)) {
      noChange = true;
      terminalState = /\(terminal state: ([a-z][a-z_]{1,60})\)/u.exec(message)?.[1] ?? terminalState;
    }
    if (/^(?:✅ Solution draft log (?:uploaded|attached)|📎 Solution draft log has been attached)/u.test(message)) publication = 'published';
    const gistFailure = /^(?:X |❌ |⚠️\s*)?(?:Failed to create gist|Gist upload failed)[: ]/i.test(message);
    const repositoryFailure = /^(?:❌ (?:Error: )?)?(?:Error uploading as shared repository|Failed to fetch authenticated GitHub username)[: ]/i.test(message);
    const uploaderFailure = /^(?:❌ |⚠️\s*)?(?:gh-upload-log failed|(?:Could not|Failed to) (?:upload|attach) (?:the |solution draft )?log)\b/i.test(message);
    if (gistFailure || repositoryFailure || uploaderFailure || (failedDestinations.size > 0 && /^gh: .*HTTP \d{3}\b/i.test(message))) {
      if (gistFailure) failedDestinations.add('gist');
      if (repositoryFailure) failedDestinations.add('repository');
      if (uploaderFailure && failedDestinations.size === 0) failedDestinations.add('external');
      httpStatus ??= Number(/\bHTTP (\d{3})\b/.exec(message)?.[1]) || null;
      continue;
    }

    if (/^(?:error\[E\d+\]:|error: could not compile\b|(?:error: )?compilation failed\b)/i.test(message)) failure = 'compiler_failure';
    if (!failure && /^(?:❌\s*)?(?:Agent reported error|AI session failed|Formal AI failed to start|Docker daemon unavailable)\b/i.test(message)) failure = 'tool_runtime_failure';
  }

  if (failedDestinations.size) publication = publication === 'published' ? 'recovered' : 'failed';
  return {
    terminalState,
    noChange,
    failure,
    solveVersion,
    backendVersion,
    formalAiWrapperVersion,
    toolVersion,
    optional: { status: publication, httpStatus, failedDestinations: [...failedDestinations] },
  };
}

const passingChecks = checks => Array.isArray(checks) && checks.length > 0 && checks.every(check => typeof check?.id === 'string' && check.id.trim() === check.id && check.id && check.conclusion === 'success') && new Set(checks.map(check => check.id)).size === checks.length;
const verified = verification => commit(verification?.source) && verification.source === verification.testedSource && passingChecks(verification.checks);
const exited = result => result?.started === true && result.signal == null && Number.isSafeInteger(result.exitCode);

/** Derive the primary classification before applying any publication receipt. */
export function makeDraftOutcome({ target, attemptKind = 'first_attempt', process: processResult, runtime = {}, links = {}, infrastructure = {}, change = null, verification, taskFailure, deferral, session, log } = {}) {
  const legacy = observeLegacyDraftLog(log);
  // Earlier compiler or runtime errors may have been resolved before solve exited.
  const legacyFailure = processResult?.started && processResult.exitCode !== 0 ? legacy.failure : null;
  const prerequisites = deferredPrerequisites(deferral);
  const beforeEffects = prerequisites && processResult?.started === false && processResult.exitCode == null && processResult.signal == null && change === null && !session && !log;
  const reliableDiff = change === 'implementation_diff';
  const noDiff = change === 'diagnostics_only' || change === 'empty_diff';
  // The PR file count can lag the log push. Keep the diff unverified, but
  // retain the diagnostic when solve independently measured a no-change exit.
  const stopped = !reliableDiff && processResult?.exitCode === EXIT_CODE_SOLVE_NO_CHANGES && (session?.noChanges || legacy.noChange);
  const terminalState = session?.terminalState ?? legacy.terminalState ?? (noDiff || stopped ? draftPlannerStop(log, target) : null);
  const noChange = noDiff || ((session?.noChanges || legacy.noChange || processResult?.exitCode === EXIT_CODE_SOLVE_NO_CHANGES) && !reliableDiff);
  let code;
  if (beforeEffects) code = 'deferred_before_effects';
  else if (infrastructure.status === 'failed') code = 'infrastructure_failure';
  else if (taskFailure === 'missing_evidence' || terminalState === 'missing_evidence' || terminalState === 'blocked_missing_evidence') code = 'missing_evidence';
  else if (taskFailure === 'unsupported_task' || terminalState === 'unsupported' || terminalState === 'unsupported_task') code = 'unsupported_task';
  else if (taskFailure === 'compiler_failure' || legacyFailure === 'compiler_failure') code = 'compiler_failure';
  else if (verification?.failed === true || taskFailure === 'incorrect_implementation') code = 'incorrect_implementation';
  else if (taskFailure === 'tool_runtime_failure' || legacyFailure === 'tool_runtime_failure') code = 'tool_runtime_failure';
  else if (attemptKind === 'continuation' && noDiff && exited(processResult) && verified(verification) && [0, EXIT_CODE_SOLVE_NO_CHANGES].includes(processResult?.exitCode)) code = 'verified_noop';
  else if (noChange || terminalState === 'planned_not_executed') code = 'no_requested_implementation';
  else if (reliableDiff && exited(processResult) && processResult.exitCode === 0) code = 'implementation_present';
  else if (processResult?.exitCode === 0) code = 'unverified_effect';
  else code = 'unknown_failure';

  let acceptance = 'rejected';
  if (code === 'deferred_before_effects') acceptance = 'deferred';
  if (code === 'verified_noop' || (code === 'implementation_present' && verified(verification))) acceptance = 'accepted';
  else if (code === 'implementation_present' || code === 'unverified_effect') acceptance = 'unverified';

  const stage = beforeEffects ? 'admission' : (infrastructure.stage ?? (['compiler_failure', 'incorrect_implementation', 'verified_noop'].includes(code) ? 'verification' : 'execution'));
  return {
    schema: OUTCOME_SCHEMA,
    primary: { code, stage, message: PRIMARY[code] },
    task: {
      target: target ?? null,
      requestedEffect: 'repository_change',
      acceptance,
      attemptKind,
      change,
      usefulChange: code === 'implementation_present',
      ...(acceptance === 'accepted' ? { verification: { source: verification.source, checks: verification.checks.map(check => ({ id: check.id, conclusion: check.conclusion })) } } : {}),
    },
    solver: { terminalState, source: session && (session.terminalState || !terminalState) ? 'session-receipt' : log ? 'legacy-log' : 'unobserved' },
    process: { started: false, exitCode: null, signal: null, ...processResult },
    runtime: { tool: 'agent', model: 'formal-ai', image: null, solveVersion: legacy.solveVersion, backendVersion: legacy.backendVersion, formalAiWrapperVersion: legacy.formalAiWrapperVersion, toolVersion: legacy.toolVersion, ...runtime },
    infrastructure: { status: 'available', ...infrastructure, ...(beforeEffects ? { status: 'deferred', prerequisites, effectsClaimed: false } : {}) },
    evidence: { optional: legacy.optional, actions: { status: 'unconfirmed', url: null } },
    links: { run: null, job: null, ...links },
  };
}

export function withActionsEvidence(outcome, { status, url, sessionLogs = null }) {
  const retained = status === 'success' && matchesArtifact(outcome.links?.run, url) && (sessionLogs == null || (Number.isSafeInteger(sessionLogs) && sessionLogs >= 0));
  return {
    ...outcome,
    evidence: { ...outcome.evidence, actions: { status: retained ? 'retained' : status === 'failure' ? 'failed' : 'unavailable', url: retained ? url : null, sessionLogs: retained ? sessionLogs : null } },
  };
}

function matchesArtifact(run, url) {
  return typeof run === 'string' && /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*$/u.test(run) && typeof url === 'string' && url.startsWith(run) && /^\/artifacts\/[1-9]\d*$/u.test(url.slice(run.length));
}

function consistentOutcome({ primary, task, process, infrastructure, evidence, links }) {
  const implementation = primary.code === 'implementation_present';
  const noop = primary.code === 'verified_noop';
  const deferred = primary.code === 'deferred_before_effects';
  if (task.usefulChange !== implementation || (task.acceptance === 'deferred') !== deferred) return false;
  if (deferred && (process.started !== false || process.signal != null || process.exitCode != null || task.change != null || infrastructure.effectsClaimed !== false || !Array.isArray(infrastructure.prerequisites) || !infrastructure.prerequisites.length || !infrastructure.prerequisites.every(pendingPrerequisite))) return false;
  if (evidence.actions?.status === 'retained' && !matchesArtifact(links.run, evidence.actions.url)) return false;
  if (implementation && (!exited(process) || process.exitCode !== 0 || task.change !== 'implementation_diff' || !['accepted', 'unverified'].includes(task.acceptance))) return false;
  if (noop && (task.attemptKind !== 'continuation' || !['empty_diff', 'diagnostics_only'].includes(task.change) || !exited(process) || ![0, EXIT_CODE_SOLVE_NO_CHANGES].includes(process.exitCode) || task.acceptance !== 'accepted')) return false;
  if ((implementation || noop) && infrastructure.status !== 'available') return false;
  return task.acceptance !== 'accepted' || ((implementation || noop) && commit(task.verification?.source) && passingChecks(task.verification.checks));
}

export function parseDraftOutcome(text) {
  try {
    const value = JSON.parse(text);
    return value?.schema === OUTCOME_SCHEMA && Object.hasOwn(PRIMARY, value.primary?.code) && ['admission', 'setup', 'execution', 'verification'].includes(value.primary?.stage) && ['accepted', 'rejected', 'deferred', 'unverified'].includes(value.task?.acceptance) && value.process && value.solver && value.runtime && value.infrastructure && value.evidence && value.links && consistentOutcome(value) ? value : null;
  } catch {
    return null;
  }
}
