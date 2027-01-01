import { parentThread } from './codex-agents.mjs';
import { actionObservations } from './action-evidence.mjs';
import { reconnectEvent, reconnectMessage } from '../../../recovery/event-index.mjs';
import { checkoutPhases } from '../../../lib/cli/solve/checkout-progress.mjs';
import { latestWorker } from '../../../lib/sessions/worker-progress.mjs';
import { readAgentLimit, readAgentScope } from '../../../lib/agents/codex/agent-limit-log.mjs';
import { sessionEvidence } from './session-evidence.mjs';
import { providerObservations } from './worker-observations.mjs';
import { stopCode, prerequisiteEvidence } from '../../../lib/sessions/stop-outcome.mjs';
import { parseSolveProgressEvent } from '../../../lib/cli/solve/progress-event.mjs';
import { gateDiagnosis, persistenceWarning, startupEvidence } from '../../../lib/cli/tasks/launch-failure.mjs';
import { readExitMarkers, stripSessionLogPrefix } from '../../../lib/runtime/child-exit.mjs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { emptyRepositoryStop, classifyTaskFailure, hasCodexUpdateFailure } from '../../../lib/cli/tasks/failure-signature.mjs';

const evidenceBytes = 4 * 1024 * 1024;

export async function readAttemptEvidence(file, start, end, maxBytes = evidenceBytes) {
  if (!file || start === null || end === null) return { available: false };
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = await handle.stat();
    const stop = Math.min(info.size, end);
    if (!info.isFile() || stop <= start) return { available: false };
    const offset = Math.max(start, stop - maxBytes);
    const buffer = Buffer.alloc(stop - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length) return { available: false };
    const excerpt = buffer.toString('utf8');
    const firstNewline = excerpt.indexOf('\n');
    const text = offset === start ? excerpt : firstNewline < 0 ? '' : excerpt.slice(firstNewline + 1);
    // A long attempt can push preflight outside the log tail. Extract only
    // typed configuration from the prefix, never failure markers or raw text.
    let initialLimit, initialScope;
    const prefixParents = [];
    if (offset > start) {
      const prefix = Buffer.alloc(Math.min(128 * 1024, stop - start));
      const read = await handle.read(prefix, 0, prefix.length, start);
      for (const line of prefix.toString('utf8', 0, read.bytesRead).split('\n').slice(0, -1)) {
        initialLimit = readAgentLimit(stripSessionLogPrefix(line)) ?? initialLimit;
        initialScope = readAgentScope(stripSessionLogPrefix(line)) ?? initialScope;
        const id = parentThread(line);
        if (id) prefixParents.push(id);
      }
    }
    const short = Number.isFinite(end) && end > info.size;
    const unterminated = buffer.at(-1) !== 10;
    const from = offset === start ? offset : firstNewline < 0 ? stop : offset + buffer.indexOf(10) + 1;
    const bounds = { from, to: stop, partial: offset > start || short || unterminated, short, unterminated, file: info.dev + '/' + info.ino };
    return { available: true, bounded: offset > start || short, bounds, text, ...(initialLimit && { initialLimit }), ...(initialScope && { initialScope }), ...(prefixParents.length && { prefixParents }) };
  } catch {
    return { available: false };
  } finally {
    await handle?.close();
  }
}

function repeatedCount(text, pattern, minimum) {
  const counts = new Map();
  for (const match of text.matchAll(pattern)) {
    if (counts.size >= 4096 && !counts.has(match[1])) continue;
    counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  return mostRepeated(counts, minimum);
}

function mostRepeated(counts, minimum) {
  return [...counts.values()]
    .filter(count => count >= minimum)
    .sort((a, b) => b - a)
    .slice(0, 3);
}

// Only top-level stdout events describe the active run. Tool results may
// themselves contain event objects copied from a different execution.
function streamActivity(lines) {
  const provider = providerObservations();
  let completedTurns = 0;
  let turns = 0;
  let reconnects = 0;
  const actions = actionObservations();
  let splitEvents = 0;
  let incompleteEvents = 0;
  const openTurns = new Set();
  let assistantMessages = 0;
  let reportedTurns = 0;
  const legacy = [];
  const pending = new Map();
  const commands = new Map();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const message = line.replace(/^\[STDOUT\]\s*/i, '');
    if (!message.startsWith('{')) {
      provider.diagnostic(line, index + 1);
      continue;
    }
    const recordLine = index + 1;
    let event;
    try {
      event = JSON.parse(message);
    } catch {
      if (!/^\{\s*"type"\s*:\s*"item\.completed"/.test(message)) continue;
      const tail = lines[index + 1]?.replace(/^\[STDOUT\]\s*/i, '');
      if (!tail || tail.startsWith('{') || message.length + tail.length > 262144) {
        incompleteEvents++;
        continue;
      }
      try {
        event = JSON.parse(message + tail);
        if (event.type !== 'item.completed' || !event.item) throw new Error('Invalid event');
        index++;
        splitEvents++;
      } catch {
        incompleteEvents++;
        continue;
      }
    }
    const thread = provider.stream(event, recordLine);
    if (!(typeof event.type === 'string' && event.type.startsWith('item.')) && /"(?:command|cmd)"\s*:/.test(message)) legacy.push(message);
    if (reconnectEvent(event)) reconnects++;
    if (event.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(event.item?.type)) {
      actions.observe(event.item, recordLine, thread);
    }
    if (event.type === 'assistant') assistantMessages++;
    if (Number.isSafeInteger(event.num_turns)) reportedTurns = Math.max(reportedTurns, event.num_turns);
    if (event.type === 'thread.started') {
      openTurns.delete(thread);
      pending.delete(thread);
    } else if (event.type === 'turn.started') {
      turns++;
      openTurns.add(thread);
    } else if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      if (event.type === 'turn.completed') completedTurns++;
      // The excerpt may start halfway through a turn.
      if (!openTurns.delete(thread)) turns++;
    }
    if (event.type !== 'item.started' && event.type !== 'item.completed') continue;
    const { command, id, type } = event.item || {};
    if (type && type !== 'command_execution') continue;
    if (typeof command !== 'string' && !(Array.isArray(command) && command.every(arg => typeof arg === 'string'))) continue;
    // A killed command can have only a start. Without an ID, count the
    // completion so a start/completion pair still counts just once.
    if (event.type === 'item.started') {
      if (!id || pending.get(thread)?.has(id)) continue;
      if (!pending.has(thread)) pending.set(thread, new Set());
      pending.get(thread).add(id);
    } else if (pending.get(thread)?.delete(id)) continue;
    // Frequency spans the whole attempt. Only recovery requires a matching thread.
    const key = JSON.stringify(command);
    if (commands.size < 4096 || commands.has(key)) commands.set(key, (commands.get(key) || 0) + 1);
  }
  // Other tools emit unpaired commands. Keep their existing threshold.
  const unpaired = repeatedCount(legacy.join('\n'), /"(?:command|cmd)"\s*:\s*("(?:[^"\\\n]|\\.){1,500}"|\[[^\n]{1,500}?\])/g, 20);
  const repeatedCommands = [...mostRepeated(commands, 2), ...unpaired].sort((a, b) => b - a).slice(0, 3);
  const { diagnostics, ...observations } = actions.summary();
  return { completedTurns, provider: provider.summary(), droppedItems: provider.droppedItems(), turns: Math.max(turns, assistantMessages, reportedTurns), repeatedCommands, reconnects, ...observations, diagnostics: { ...diagnostics, splitEvents, incompleteEvents } };
}

export function summarizeTaskEvidence({ available, bounded, text = '', initialLimit, initialScope }, attempt) {
  const signature = classifyTaskFailure(attempt, text);
  const launchFailure = persistenceWarning(attempt.exitReason);
  const launch = {};
  if (attempt.startup) {
    launch.startup = startupEvidence(attempt.startup);
    const diagnosis = gateDiagnosis(launch.startup, attempt.exitCode);
    if (diagnosis) launch.diagnosis = diagnosis;
  }
  if (launchFailure) {
    launch.launchFailure = launchFailure;
    // Unlimited launches can have a timed gate. Its fallback may run the
    // command even though Hive Mind never explicitly released the gate.
    const command = String(attempt.command ?? '');
    if (command.includes('/tmp/hive-mind-disk-baseline-') && command.includes('while [ ! -e "$gate" ];') && launchFailure.running === false) launch.taskNeverStarted = true;
  }
  const worker = latestWorker(text || '', attempt, Date.now());
  if (worker) launch.worker = worker;
  if (attempt.terminalObservation) launch.terminalObservation = sessionEvidence(attempt).terminalObservation;
  if (attempt.memoryReports) launch.memoryReports = sessionEvidence(attempt).memoryReports;
  if (signature === 'repository-empty') launch.stopOutcome = emptyRepositoryStop(text);
  if (attempt.stopOutcome) launch.stopOutcome = sessionEvidence(attempt).stopOutcome;
  if (!launch.stopOutcome && ['merge-prerequisite', 'merge-prerequisite-unverified'].includes(signature)) launch.stopOutcome = { reason: signature.replaceAll('-', '_') };
  if (attempt.exitCode === 0 && (attempt.cgroupMemory?.oomEvents > 0 || attempt.cgroupMemory?.oomKills > 0 || launch.memoryReports?.some(report => report.kills > 0))) launch.memoryWarning = 'Cgroup memory event observed during a successful execution. Recovery unknown.';
  if (!available) return { available, signature, ...launch };
  if (initialScope) launch.codexAgentScope = initialScope;
  if (initialLimit) launch.codexAgentLimit = initialLimit;
  const lines = text.split('\n').map(stripSessionLogPrefix);
  for (const line of lines) {
    const scope = readAgentScope(line);
    if (scope) launch.codexAgentScope = scope;
    const limit = readAgentLimit(line);
    if (limit) launch.codexAgentLimit = limit;
  }
  const activity = streamActivity(lines);
  if (activity.completedTurns) launch.completedTurns = activity.completedTurns;
  if (activity.actionEvidence) launch.actionEvidence = activity.actionEvidence;
  if (activity.droppedItems.length) launch.droppedItems = activity.droppedItems;
  if (Object.keys(activity.provider).length) launch.providerEvidence = activity.provider;
  const output = lines.filter(line => !/^\s*(?:[[{}"\]]|[-+]\s)|"\w+"\s*:/.test(line));
  const plainTurns = output.reduce((maximum, line) => Math.max(maximum, Number(/Session num_turns:\s*(\d{1,8})\b/.exec(line)?.[1] ?? 0)), 0);
  const turns = Math.max(plainTurns, activity.turns);
  const { child } = readExitMarkers(text);
  if (launchFailure) {
    launch.zeroTurns = turns === 0;
    if (turns || child) delete launch.taskNeverStarted;
  }
  const noChanges = output.some(line => /^(?:\S+Z\s+)?\s*(?:💬 Posted:\s*)?No changes were produced\b/.test(line));
  const event = parseSolveProgressEvent(text);
  if (checkoutPhases.includes(event?.phase)) {
    launch.checkout = { phase: event.phase };
    for (const key of ['attempt', 'percent', 'objects', 'total', 'cloneMs']) if (Number.isSafeInteger(event[key]) && event[key] >= 0) launch.checkout[key] = event[key];
  }
  const reason = stopCode(text);
  if (!launch.stopOutcome && reason) launch.stopOutcome = { reason };
  if (attempt.exitCode > 0) {
    const records = lines.map(line => line.replace(/^\s*(?:\[STDOUT\]\s*)?/, ''));
    const hold = records.findLastIndex(line => /^⚠️\s+AUTO-MERGE HELD BACK:\s+\d+ declared merge prerequisite/.test(line));
    if (!launch.stopOutcome && hold >= 0 && event?.decision !== 'success') launch.stopOutcome = { reason: 'merge_prerequisite' };
    if (launch.stopOutcome?.reason === 'merge_prerequisite') {
      const refs = records.slice(Math.max(0, hold)).flatMap(line => (line.startsWith('[HIVE-MIND PREREQUISITE]') || (hold >= 0 && line.startsWith('- Declared in the ')) ? prerequisiteEvidence(line) : []));
      if (refs.length) launch.prerequisites = refs.slice(0, 20);
    }
  }

  // A stream marker describes the solver's decision. Only inspection can
  // correlate the separate receipt with this attempt, PR and checked head.
  const solverSuccess = attempt.exitCode === 0 && event?.phase === 'finished' && event.decision === 'success' && ['auto-merged', 'merged', 'mergeable'].includes(event.reason);
  const providerRetries = new Set(lines.filter(line => /^(?:\[STDERR\]\s*)?[^{}"\n]{0,300}responses_retry: retrying response stream/.test(line))).size;
  const retries = output.filter(line => /Retry \d+ in .{1,240}\((?:session preserved|resume requested)\b/.test(line)).length;
  const reconnects = activity.reconnects + output.filter(reconnectMessage).length;
  const { repeatedCommands, failedCommands } = activity;
  const counts = Object.fromEntries(Object.entries(activity.diagnostics).filter(([, n]) => n));
  if (Object.keys(counts).length) launch.toolEvidence = counts;
  const githubRetryExhaustions = output.filter(line => /\b(?:gh )?pr diff\b.{0,300}exhausted|exhausted.{0,200}\b(?:gh )?pr diff\b/i.test(line)).length;
  const githubRetries = output.filter(line => /\bgh (?:pr|issue|api|run)\b.{0,300}retrying/i.test(line)).length;
  const httpFallbacks = output.filter(line => /falling back to (?:http|https)/i.test(line)).length;
  const progressIncomplete = !solverSuccess && lines.some(line => line.startsWith('[HIVE-MIND SOLVE]'));
  if (attempt.exitCode === 0 && progressIncomplete) launch.incompleteEvidence = true;
  const repeatedToolCalls = repeatedCount(text, /"type"\s*:\s*"mcp_tool_call"[^\n]{0,200}?("server"\s*:\s*"[^"\n]{1,100}"[^\n]{0,100}?"tool"\s*:\s*"[^"\n]{1,200}"[^\n]{0,100}?"arguments"\s*:\s*\{[^{}\n]{0,300}\})/g, 20);
  const repeatedMessages = repeatedCount(text, /"type"\s*:\s*"(?:agent_message|text)"[^\n]{0,200}?"text"\s*:\s*"((?:[^"\\\n]|\\.){1,300})"/g, 10);
  return { available, bounded, signature, ...launch, ...(child && { child }), ...(hasCodexUpdateFailure(text) && { codexUpdateFailed: true }), turns, noChanges, ...(providerRetries && { providerRetries }), ...(solverSuccess && { solverSuccess, incompleteEvidence: true }), ...(failedCommands && { failedCommands }), ...(githubRetryExhaustions && { githubRetryExhaustions }), ...(githubRetries && { githubRetries }), ...(httpFallbacks && { httpFallbacks }), possibleFalseSuccess: attempt.exitCode === 0 && (noChanges || progressIncomplete), retries, reconnects, repeatedCommands, repeatedToolCalls, repeatedMessages };
}
