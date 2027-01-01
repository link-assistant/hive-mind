import { finishDescription } from '../../lib/sessions/finish-evidence.mjs';
import { workerWarnings } from './lib/worker-observations.mjs';
import { describeStopOutcome } from '../../lib/sessions/stop-outcome.mjs';
import { describeAgentLimit } from '../../lib/agents/codex/agent-limit-log.mjs';
import { correlatedEvents, eventLines } from './lib/correlated-events.mjs';
import { launchIncidentLines } from './lib/launch-failures.mjs';
import { launchSignature } from '../../lib/cli/tasks/launch-failure.mjs';
import { historyGuidance } from '../../codex-state/failure.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { collectTaskEvidence, groupTaskFailures, groupTaskFailuresBySignature, inspectTasks, inspectTaskWindow } from '../index.mjs';
import { outputTasks, selectTargets, trackedRecords } from './lib/targets.mjs';
import { taskLink } from '../../lib/sessions/task-target.mjs';
import { taskUuidPattern, attemptEvidence, failureKind, selectedAttempt, selectTask, taskAttempts, taskBackend, timestamp, validateReportLimit, validateTaskUuid } from './lib/inspection.mjs';
import { withIncidentDeadline } from '../../lib/github/manager/incident.mjs';
import { incidentKey, postIncident, publicationUrl, readSinglePublication, withIncidentLock, writePublicationState } from '../../lib/github/manager/incident-publication.mjs';
import { routedIssue, validateHostSignature, validateIncidentRoutes } from './lib/incident-routes.mjs';
import { findReport, readIssue, reconcileReport } from '../../lib/github/manager/issue-history.mjs';
import { resolveBotStateDir } from '../../lib/sessions/store.mjs';
import { sanitizeForPublication } from '../../lib/logging/sanitize/token-sanitization.mjs';
import { listTrackedTasks } from './list.mjs';

export { latestAttempt, taskAttempts } from './lib/inspection.mjs';
export { listTrackedTasks } from './list.mjs';

const usage = `Usage: hive-manager tasks report [--limit NUMBER] [--group [--by-signature]]
       hive-manager tasks report [--collect] UUID_OR_TASK_URL [--attempt NUMBER] [--output-format json|text|links-notation]
       hive-manager tasks report --window UUID [--attempt NUMBER]
       hive-manager tasks report --incident UUID [--attempt NUMBER] [--host-signature NAME] [--destination OWNER/REPO [--follow-up ISSUE | --routes FILE] [--publish SHA256 [--confirm-absent TOKEN]]]
       hive-manager tasks report --incident UUID --destination OWNER/REPO --reconcile [--attempt NUMBER] [--legacy-ledger FILE] [--follow-up ISSUE | --routes FILE] [--installed-version VERSION]
Summarize tracked tasks and recent failures without command lines or logs.
Use --group to count repeat failures by backend and exit evidence across recorded attempts.
Add --by-signature to distinguish known causes using bounded attempt logs.
Use --collect to find retry loops and suspicious exits in a bounded excerpt of one task attempt's log.
An incident preview describes one failure. Approve its digest to open an issue or comment on an existing issue.
Only use --confirm-absent after verifying that GitHub did not accept the previous write.
Use --routes to select a follow-up from a JSON file keyed by the failure group.
Use --reconcile to check past reports and review closed issues without publishing.
`;

function requestedAttempt(value) {
  const attempt = value === undefined ? undefined : Number(value);
  if (attempt !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(attempt) || attempt < 1)) throw new Error('Use a positive attempt number.');
  return attempt;
}

async function reportTasks() {
  return trackedRecords({ report: true });
}

// Only publish enumerated context and numeric counters, never log lines,
// arbitrary exitReason text, command arguments, or paths.
function incidentContext(task, attempt, evidence) {
  const lines = evidence.diagnosis ? [evidence.diagnosis] : [];
  const command = String(attempt.command || task.command || '').match(/(?:^|[/'"\s])(solve|hive|claude|codex)(?:['"\s]|$)/)?.[1];
  if (command && !evidence.launchFailure) lines.push('Command ' + command);
  const tool = evidence.child?.tool || task.options?.tool;
  if (/^(?:claude|codex|opencode|qwen code|gemini|agent)$/i.test(tool)) lines.push('Tool ' + tool);
  if (evidence.stopOutcome) {
    lines.push(describeStopOutcome(evidence.stopOutcome));
    if (/^[a-f0-9]{40}$/.test(evidence.solveDecision?.checkedHeadSha)) lines.push('Checked head ' + evidence.solveDecision.checkedHeadSha);
    for (const ref of evidence.prerequisites || []) lines.push('Declared in the ' + ref.source + ' · #' + ref.number + ' · ' + ref.state);
  }
  if (evidence.wrapper === 'completion unverified') lines.push('Wrapper completion unverified');
  if (evidence.providerEvidence?.hooksUnavailable) lines.push('Hook runner unavailable. Hook checks skipped.');
  if (evidence.providerEvidence?.unsupportedPricing) lines.push('Price estimate unavailable.');
  if (evidence.memoryWarning) lines.push(evidence.memoryWarning);
  if (evidence.checkout) lines.push('Repository phase ' + evidence.checkout.phase);
  if (evidence.bounded) lines.push('Partial log. Event counts are lower bounds.');
  if (evidence.codexAgentLimit) lines.push(describeAgentLimit(evidence.codexAgentLimit));
  if (evidence.child) lines.push('AI tool exit code ' + evidence.child.code);
  if (!evidence.launchFailure && /^(?:memory-exhaustion(?: \((?:cgroup-oom-killer|v8-heap-limit|docker-oom-killed)\))?|out-of-memory|signal \(SIG(?:KILL|ABRT|TERM|INT)(?:; cause unknown)?\))$/.test(attempt.exitReason)) lines.push('exitReason ' + attempt.exitReason);
  for (const [name, fields, source] of [
    ['Reconnect scan', ['from', 'to', 'indexedThrough', 'rotations', 'beforeRotation', 'complete'], evidence.reconnectScan],
    ['Checkout', ['attempt', 'percent', 'objects', 'total', 'cloneMs'], evidence.checkout],
    ['cgroupMemory', ['limitBytes', 'peakBytes', 'oomEvents', 'oomKills'], attempt.cgroupMemory],
    ['exitEvidence', ['daemonRestart', 'mainOom'], attempt.exitEvidence],
    ['Evidence', ['turns', 'completedTurns', 'retries', 'reconnects', 'providerRetries', 'githubRetries', 'githubRetryExhaustions', 'httpFallbacks'], evidence],
    ['Worker warnings', Object.keys(workerWarnings), evidence.providerEvidence],
    ['Provider observations', ['unknownTurnDrops', 'distinctDroppedTurns', 'distinctDroppedPairs', 'dropsDuringResume', 'statsigWarnings', 'analyticsWarnings', 'invalidCacheTtl', 'modelRefreshTimeouts', 'webSocketWarnings', 'requiredMcpWarnings', 'mcpWarnings', 'httpFallbackEvents', 'quotaFailureRecords', 'distinctQuotaFailures', 'laterTurnCompleted'], evidence.providerEvidence],
    ['Tool observations', ['failedTools', 'splitEvents', 'incompleteEvents', 'recoveredActions', 'unconfirmedActions'], evidence.toolEvidence],
  ]) {
    const values = fields.filter(k => Number.isSafeInteger(source?.[k]) || typeof source?.[k] === 'boolean').map(k => k + '=' + source[k]);
    if (values.length) lines.push(name + ' ' + values.join(', '));
  }
  const chain = attempt.previousExecutionUuids || task.previousExecutionUuids || task.options?.previousExecutionUuids;
  if (Array.isArray(chain)) {
    const ids = chain.filter(id => typeof id === 'string' && taskUuidPattern.test(id));
    if (ids.length) lines.push('previousExecutionUuids ' + ids.join(', '));
  }
  return lines.map(line => '\n- ' + line).join('');
}

async function incidentPreview(task, requestedAttempt, destination, explicitFollowUp, routes, hostSignature) {
  const attempts = taskAttempts(task);
  const attempt = attempts.get(requestedAttempt);
  const launch = attempt && launchSignature(attempt);
  if (!attempt || attempt.status === 'executing' || !Number.isSafeInteger(attempt.number) || attempt.number < 1 || (!launch && (attempt.status !== 'executed' || !Number.isSafeInteger(attempt.exitCode) || attempt.exitCode <= 0))) throw new Error('The selected attempt has no confirmed failed exit.');
  const backend = taskBackend(task);
  validateHostSignature(hostSignature, backend, attempt.exitCode);
  const evidence = await attemptEvidence(task, attempts, attempt);
  if (failureKind(attempt) === 'Operator stop' || evidence.signature === 'operator-stop') throw new Error('Operator stop (/stop). This attempt is not a publishable crash.');
  const followUp = routes === undefined ? explicitFollowUp : routedIssue(validateIncidentRoutes(JSON.parse(await readFile(routes, 'utf8'))), backend, attempt, hostSignature ?? evidence.signature);
  const title = await sanitizeForPublication(`[hive-manager] Task failure ${task.uuid} (attempt ${attempt.number})`);
  const marker = `<!-- hive-manager-task: ${task.uuid}/${attempt.number} -->`;
  const exit = launch ? launchIncidentLines(evidence, attempt.exitCode).join('\n') : `- Exit code ${attempt.exitCode}`;
  const body = await sanitizeForPublication(`${marker}
## Task failure

- ${attempt.status === 'launch-failed' ? 'Session' : 'Execution'} \`${task.uuid}\`
- Attempt ${attempt.number}
- Backend \`${backend}\`
${exit ? exit + '\n' : ''}- ${historyGuidance(evidence.signature) || failureKind(attempt)}${evidence.signature ? `\n- ${launch ? 'Failure' : 'Log'} signature \`${evidence.signature}\`` : ''}${evidence.codexUpdateFailed ? '\n- Codex update failed during this attempt' : ''}${hostSignature ? `\n- Reviewed host journal correlation \`${hostSignature}\`` : ''}
- ${launch ? 'Launch requested' : 'Started'} ${timestamp(attempt.startedAt)}
- ${finishDescription(attempt)}${incidentContext(task, attempt, evidence)}
${eventLines(await correlatedEvents(task, attempt)).join('\n')}

Generated from ${launch ? 'launch evidence' : "start-command's execution record"} by Hive Mind Manager.
`);
  const digest = createHash('sha256').update(JSON.stringify({ destination, followUp, title, body })).digest('hex');
  // Links are for the operator preview only. A publication destination may be public.
  return { destination, followUp, title, body, marker, digest, id: task.uuid, attempt: attempt.number, issueUrl: task.issueUrl || evidence.issueUrl, prUrl: task.prUrl || evidence.prUrl };
}

async function requireOpenIssue(destination, followUp) {
  const issue = await readIssue(destination, followUp);
  if (issue.state !== 'open') throw new Error('Follow-up requires an open GitHub issue in the destination repository.');
}

async function publishIncident({ destination, followUp, title, body, marker, id, attempt }, confirmation) {
  const key = incidentKey(destination, marker, followUp);
  const state = resolve(resolveBotStateDir(), `incident-${key}.json`);
  return withIncidentLock(`hive-manager-incident-${key}`, async () => {
    const previous = await readSinglePublication(destination, marker, followUp);
    if (previous && !previous.pending) return previous.url;
    const knownIssue = followUp === undefined ? undefined : await readIssue(destination, followUp);
    const duplicate = await findReport({ destination, id, attempt, followUp, knownIssue, publishTitle: title, recentSince: previous?.pending && followUp === undefined ? previous.since : undefined });
    if (duplicate) {
      if (previous?.pending && publicationUrl(destination, followUp, duplicate.url)) await writePublicationState(state, { url: duplicate.url });
      return duplicate.url;
    }
    if (previous) {
      const token = createHash('sha256')
        .update(JSON.stringify([key, previous.since, previous.nonce]))
        .digest('hex');
      if (confirmation !== token) throw new Error(`The previous publication is unconfirmed. Verify ${marker} at ${destination}. If the write is still in progress or uncertain, retry later. Only after confirming it was never accepted, repeat the approved command with --confirm-absent ${token}.`);
    } else if (confirmation !== undefined) {
      throw new Error('No matching pending publication. Review the incident before publishing again.');
    }

    const [approvedTitle, approvedBody] = await Promise.all([sanitizeForPublication(title), sanitizeForPublication(body)]);
    if (approvedTitle !== title || approvedBody !== body) throw new Error('The incident text changed during publication sanitization. Review a fresh preview.');
    if (followUp !== undefined) await requireOpenIssue(destination, followUp);
    await writePublicationState(state, { pending: true, nonce: randomUUID(), since: new Date(Date.now() - 60_000).toISOString() }, !previous);
    try {
      const url = await postIncident({ destination, followUp, title: approvedTitle, body: approvedBody });
      await writePublicationState(state, { url });
      return url;
    } catch (error) {
      throw new Error(`Incident publication could not be confirmed. ${error.message} Retry the approved command to reconcile ${marker} at ${destination}. Pending record: ${state}.`, { cause: error });
    }
  });
}

async function report() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'output-format': { type: 'string' }, help: { type: 'boolean', short: 'h' }, limit: { type: 'string', default: '25' }, group: { type: 'boolean' }, 'by-signature': { type: 'boolean' }, window: { type: 'string' }, collect: { type: 'string' }, incident: { type: 'string' }, attempt: { type: 'string' }, 'host-signature': { type: 'string' }, destination: { type: 'string' }, 'follow-up': { type: 'string' }, routes: { type: 'string' }, publish: { type: 'string' }, 'confirm-absent': { type: 'string' }, reconcile: { type: 'boolean' }, 'legacy-ledger': { type: 'string' }, 'installed-version': { type: 'string' } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (values['confirm-absent'] !== undefined && !values.publish) throw new Error('--confirm-absent requires --publish and the approved digest.');
  if (positionals.length > 1 || (positionals.length === 1 && values.collect !== undefined)) throw new Error('Specify one task UUID.');
  const collect = values.collect ?? positionals[0];
  if (values['by-signature'] && !values.group) throw new Error('Use --by-signature with --group.');
  const hasPublicationOptions = [values.destination, values.publish, values['follow-up'], values.routes, values['host-signature'], values.reconcile, values['legacy-ledger'], values['installed-version']].some(value => value !== undefined);
  if (collect !== undefined) {
    if (values.group || values.window !== undefined || values.incident !== undefined || hasPublicationOptions) throw new Error('Collect evidence for one task separately from the other report modes.');
    const url = taskLink(collect);
    if (!url) validateTaskUuid(collect);
    const tasks = await trackedRecords({ report: true });
    const selected = selectTargets(tasks, collect);
    if (url && !selected.length) throw new Error('No tracked execution matches that URL.');
    const results = [];
    for (const uuid of selected.length ? selected.map(task => task.uuid) : [collect]) results.push(await collectTaskEvidence(tasks, { uuid, attempt: requestedAttempt(values.attempt) }));
    outputTasks(url ? results : results[0], values['output-format']);
    return;
  }
  if (values.window !== undefined) {
    if (values.group || values.incident !== undefined || hasPublicationOptions) throw new Error('Select the task window separately from grouping and incident publication.');
    const attempt = requestedAttempt(values.attempt);
    validateTaskUuid(values.window);
    const { startedAt, finishedAt } = inspectTaskWindow(await listTrackedTasks(), { uuid: values.window, attempt });
    const end = finishedAt ?? new Date().toISOString();
    if (values['output-format']) outputTasks({ startedAt, finishedAt: end }, values['output-format']);
    else process.stdout.write(`${startedAt}\t${end}\n`);
    return;
  }
  if (values.incident !== undefined) {
    if (values.group) throw new Error('Select either --group or --incident.');
    const destination = values.destination?.toLowerCase() ?? null;
    const explicitFollowUp = values['follow-up'] === undefined ? undefined : Number(values['follow-up']);
    const attempt = requestedAttempt(values.attempt);
    const expectedDigest = values.publish?.replace(/^sha256:/, '');
    if ((destination !== null && !/^[a-z\d][a-z\d-]*\/[a-z\d_-][a-z\d_.-]*$/.test(destination)) || (expectedDigest !== undefined && (!destination || !/^[a-f\d]{64}$/.test(expectedDigest)))) throw new Error('Publishing requires a GitHub destination and the approved preview digest.');
    if (explicitFollowUp !== undefined && (!destination || !/^\d+$/.test(values['follow-up']) || !Number.isSafeInteger(explicitFollowUp) || explicitFollowUp < 1)) throw new Error('Specify a GitHub destination and a positive issue number for follow-up.');
    if (values.routes !== undefined && (!destination || explicitFollowUp !== undefined)) throw new Error('Incident routes require a GitHub destination and replace --follow-up.');
    if (values.reconcile && (!destination || expectedDigest !== undefined)) throw new Error('--reconcile requires a destination and is read-only.');
    if (!values.reconcile && (values['legacy-ledger'] !== undefined || values['installed-version'] !== undefined)) throw new Error('Use --legacy-ledger and --installed-version with --reconcile.');
    const installedVersion = values['installed-version']?.replace(/^v/, '');
    if (installedVersion !== undefined && !/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(installedVersion)) throw new Error('Specify the installed Hive Mind release version.');
    validateTaskUuid(values.incident);
    const task = selectTask(await reportTasks(), values.incident);
    const preview = await incidentPreview(task, attempt ?? selectedAttempt(task, values.incident), destination, explicitFollowUp, values.routes, values['host-signature']);
    if (values.reconcile) {
      const { followUp, title, body } = preview;
      const version = installedVersion ?? JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')).version;
      const reconciliation = await withIncidentDeadline(() => reconcileReport(preview, values['legacy-ledger'], version));
      process.stdout.write(`${JSON.stringify({ destination, followUp, title, body, issueUrl: preview.issueUrl, prUrl: preview.prUrl, reconciliation }, null, 2)}\n`);
    } else if (!values.publish) {
      if (preview.followUp !== undefined) await requireOpenIssue(destination, preview.followUp);
      const { followUp, title, body, digest } = preview;
      process.stdout.write(`${JSON.stringify({ destination, followUp, title, body, issueUrl: preview.issueUrl, prUrl: preview.prUrl, digest: `sha256:${digest}` }, null, 2)}\n`);
    } else {
      if (preview.digest !== expectedDigest) throw new Error('The incident or destination changed since review.');
      process.stdout.write(`${await publishIncident(preview, values['confirm-absent'])}\n`);
    }
    return;
  }
  if (values.attempt !== undefined || hasPublicationOptions) throw new Error('The attempt and publication options require --incident UUID.');
  const limit = /^\d+$/.test(values.limit) ? Number(values.limit) : NaN;
  validateReportLimit(limit);
  const tasks = await reportTasks();
  const result = values['by-signature'] ? await groupTaskFailuresBySignature(tasks, { limit }) : values.group ? groupTaskFailures(tasks, { limit }) : inspectTasks(tasks, { limit });
  outputTasks(result, values['output-format']);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await report();
  } catch (error) {
    process.stderr.write(`hive-manager: ${error.message}\n`);
    process.exitCode = 1;
  }
}
