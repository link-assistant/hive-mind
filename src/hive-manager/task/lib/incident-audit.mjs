import { stoppedAttempt } from '../../../lib/cli/tasks/failure-signature.mjs';
import { segmentObservations, threadScope, workerEvent } from './worker-observations.mjs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBotLogDir, retainedBotLogs } from '../../../lib/telegram/state/logger.mjs';
import { taskAttempts, readSelectedAttempt, latestAttempt } from './inspection.mjs';
import { readAttemptEvidence } from './evidence.mjs';

// Treat text as an observation. A warning (including a quoted test failure)
// cannot change the outcome of an execution or establish a dependency defect.
const categories = {
  expectedSkip: /message is not modified|stopped chat|chat is stopped|already connected|expected shutdown/i,
  recovered: /accepted after \d+ retries|probe recovered|auth(?:entication)? reconciliation recovered/i,
  awaitingLog: /awaiting log|(?:footer|live pr link).*ENOENT/i,
  transportRetry: /getUpdates retry|responses_retry:|retrying response stream/i,
  telemetry: /analytics.*fail|pricing.*unavailable|refresh.*models?.*time.*out/i,
  membership: /(?:getChatMemberCount|getChatAdministrators) failed|could not verify membership/i,
  delivery: /sendMessage failed|editMessageText failed|delivery failed/i,
  provider: /subscription.*401|no usable windows|auth(?:entication)? reconciliation|authentication change could not be reconciled|quota.*unavailable/i,
  storage: /ENOSPC|EDQUOT|database is locked|unable to open database|disk quota exceeded/i,
  monitoring: /(?:monitor|status query failed).*SIGTERM|docker stats.*timed out|missed heartbeat|guard.*stale/i,
  history: /unknown turn|turn not found|initial commit.*detect|could not safely detect initial commit/i,
  startup: /launch.failed|prepar.*failed|gate.*expired|unparseable configuration/i,
  tools: /playwright.*(?:timeout|failed)|browser_\w+ failed|mcp_tool_call.*"status"\s*:\s*"failed"|execution context was destroyed/i,
  configuration: /deprecated|pre-commit.*(?:missing|not installed)/i,
  transcript: /truncated|policy rejection|goal conflict|empty final message/i,
  command: /cannot find (?:package|module)|assertionerror|test failed|lint error|compilation failed|certificate verify failed/i,
  cleanup: /docker rm.*failed|waiting for container removal/i,
};
export function auditSegment({ available, bounded, text = '' }, source, seen = new Set()) {
  if (!available) return { source, coverage: 'missing or unreadable' };
  const observations = segmentObservations();
  const scope = threadScope();
  const counts = {};
  let repeated = 0;
  let lineNumber = 0;
  for (const line of text.split('\n')) {
    lineNumber++;
    const event = source === 'worker' && workerEvent(line);
    const thread = scope(event);
    if (event?.type === 'item.started' || ['agent_message', 'reasoning'].includes(event?.item?.type)) continue;
    const item = event?.type === 'item.completed' ? event.item : undefined;
    // Match repeated follower records even if their outer timestamps differ.
    const key = item?.id ? JSON.stringify([thread, item]) : event ? JSON.stringify([thread, line]) : line;
    if (seen.has(key)) {
      repeated++;
      continue;
    }
    if (item?.id) seen.add(key);
    const output = item?.type === 'command_execution' ? String(item.aggregated_output || '') : line;
    const kind = observations.record(output, lineNumber, item, thread);
    const category = item?.type === 'command_execution' ? kind : (Object.keys(categories).find(name => categories[name].test(output)) ?? kind);
    if (!category) continue;
    seen.add(key);
    counts[category] = (counts[category] || 0) + 1;
  }
  return { source, coverage: bounded ? 'partial' : 'complete segment', observations: counts, repeated, ...observations.summary() };
}

// Never attribute an unqualified follower line to an arbitrary attempt.
export function joinBot(segment, attempts) {
  const index = new Map();
  for (const attempt of attempts) {
    for (const key of [attempt.execution, attempt.session].filter(Boolean)) {
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(attempt);
    }
  }
  const groups = new Map();
  for (const line of (segment.text || '').split('\n')) {
    const tokens = line.match(/[a-zA-Z0-9_-]+/g) || [];
    const matches = tokens.map(token => index.get(token)).filter(Boolean);
    if (!matches.length) continue;
    const number = /\battempt"?[ =:#]+(\d+)\b(?!\/)/i.exec(line)?.[1];
    const candidates = [...matches[0]].filter(a => matches.every(set => set.has(a)) && (!number || Number(number) === a.attempt));
    if (candidates.length !== 1) continue;
    const target = candidates[0];
    if (!groups.has(target)) groups.set(target, new Set());
    groups.get(target).add(line);
  }
  for (const [target, lines] of groups) {
    const audit = auditSegment({ ...segment, text: [...lines].join('\n') }, 'bot');
    (target.bot ??= []).push(audit);
  }
}
function outcomeOf(attempt) {
  if (stoppedAttempt(attempt)) return 'stopped';
  if (['executing', 'running', 'paused', 'launching', 'queued', 'pending'].includes(attempt.status)) return attempt.status;
  if (['failed', 'launch-failed'].includes(attempt.status) || attempt.exitCode > 0) return 'failed';
  return attempt.exitCode === 0 ? 'succeeded' : 'unknown';
}

export async function auditAttempts(records, dir = resolveBotLogDir(), executionStore = records ? 'available' : 'unknown', history = []) {
  const attempts = [];
  for (const task of records || []) {
    const entries = taskAttempts(task);
    for (const attempt of entries.values()) {
      const failedThenRecovered = outcomeOf(attempt) === 'failed' && [...entries.values()].some(next => next.number > attempt.number && outcomeOf(next) === 'succeeded');
      const outcome = failedThenRecovered ? 'failed then recovered' : outcomeOf(attempt);
      const evidence = await readSelectedAttempt(task, entries, attempt, 512 * 1024);
      attempts.push({ session: attempt.launchSession || attempt.sessionName || attempt.attempt?.sessionName || (attempt.number === latestAttempt(task) ? task.options?.sessionName : undefined), execution: task.uuid, attempt: attempt.number, outcome, exitCode: attempt.exitCode, ...auditSegment(evidence, 'worker') });
    }
  }
  // A journal entry sometimes outlives the execution store. Never infer an
  // attempt number from journal order, or a cause from container removal.
  const retained = Map.groupBy(attempts, a => a.execution);
  const journal = new Set();
  for (const event of history) {
    const known = retained.get(event.executionUuid);
    if (event.sessionName && known?.some(a => a.session === event.sessionName)) continue;
    // Absence of a session ID cannot identify a particular execution attempt.
    // Keep unmatched records visible without assigning them a sequence number.
    const key = JSON.stringify([event.executionUuid, event.sessionName, event.launchAttempt, event.ts, event.status, event.exitCode]);
    if (journal.has(key)) continue;
    journal.add(key);
    attempts.push({ session: event.sessionName, execution: event.executionUuid, attempt: null, outcome: outcomeOf(event), exitCode: event.exitCode, at: event.ts, ...(known?.some(a => !a.session) && { possibleOverlap: true }), source: 'journal', coverage: 'missing or unreadable' });
  }
  const files = await readdir(dir).catch(() => null);
  const names = retainedBotLogs(files || []);
  const bot = [];
  const joined = new Set();
  const observed = new Set();
  for (const name of names.slice(0, 8)) {
    const segment = await readAttemptEvidence(join(dir, name), 0, Infinity, 512 * 1024);
    const unique = (segment.text || '').split('\n').filter(line => {
      if (joined.has(line)) return false;
      joined.add(line);
      return true;
    });
    joinBot({ ...segment, text: unique.join('\n') }, attempts);
    bot.push(auditSegment(segment, 'bot', observed));
  }
  const missingWorkerLogs = attempts.filter(a => a.coverage === 'missing or unreadable').length;
  const partialSegments = [...attempts, ...bot].filter(a => a.coverage === 'partial').length;
  const missingBotLogs = bot.filter(b => b.coverage === 'missing or unreadable').length;
  const incomplete = executionStore !== 'available' || !bot.length || names.length > bot.length || Boolean(missingWorkerLogs || missingBotLogs || partialSegments);
  return { attempts, bot, coverage: { incomplete, executionStore, missingWorkerLogs, missingBotLogs, partialSegments, botDirectory: files ? 'available' : 'unavailable', botLogs: names.length, unreadLogs: names.length - bot.length, maxBytesPerSegment: 512 * 1024 } };
}
