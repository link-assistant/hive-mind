import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBotLogDir, retainedBotLogs } from '../../../lib/telegram/state/logger.mjs';
import { taskAttempts, readSelectedAttempt } from './inspection.mjs';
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
export function auditSegment({ available, bounded, text = '' }, source) {
  if (!available) return { source, coverage: 'missing or unreadable' };
  const seen = new Set(),
    counts = {};
  let repeated = 0;
  for (const line of text.split('\n')) {
    const category = Object.keys(categories).find(name => categories[name].test(line));
    if (!category) continue;
    if (seen.has(line)) {
      repeated++;
      continue;
    }
    seen.add(line);
    counts[category] = (counts[category] || 0) + 1;
  }
  return { source, coverage: bounded ? 'partial' : 'complete segment', observations: counts, repeated };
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
    const number = /\battempt[ =:#]+(\d+)\b(?!\/)/i.exec(line)?.[1];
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
export async function auditAttempts(records, dir = resolveBotLogDir(), executionStore = records ? 'available' : 'unknown') {
  const attempts = [];
  for (const task of records || []) {
    const entries = taskAttempts(task);
    for (const attempt of entries.values()) {
      const outcome = attempt.exitCode === 0 ? 'succeeded' : Number.isInteger(attempt.exitCode) ? (task.exitCode === 0 ? 'failed then recovered' : 'failed') : attempt.status;
      const evidence = await readSelectedAttempt(task, entries, attempt, 512 * 1024);
      attempts.push({ session: attempt.launchSession || task.options?.sessionName, execution: task.uuid, attempt: attempt.number, outcome, exitCode: attempt.exitCode, ...auditSegment(evidence, 'worker') });
    }
  }
  const files = await readdir(dir).catch(() => null);
  const names = retainedBotLogs(files || []);
  const bot = [];
  for (const name of names.slice(0, 8)) {
    const segment = await readAttemptEvidence(join(dir, name), 0, Infinity, 512 * 1024);
    joinBot(segment, attempts);
    bot.push(auditSegment(segment, 'bot'));
  }
  return { attempts, bot, coverage: { executionStore, botDirectory: files ? 'available' : 'unavailable', botLogs: names.length, unreadLogs: names.length - bot.length, maxBytesPerSegment: 512 * 1024 } };
}
