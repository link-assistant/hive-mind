import { parseSolveProgressEvent } from '../../../lib/cli/solve/progress-event.mjs';
import { persistenceWarning, startupEvidence } from '../../../lib/cli/tasks/launch-failure.mjs';
import { readExitMarkers } from '../../../lib/runtime/child-exit.mjs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { classifyTaskFailure, hasCodexUpdateFailure } from '../../../lib/cli/tasks/failure-signature.mjs';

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
    return { available: true, bounded: offset > start || (Number.isFinite(end) && end > info.size), text };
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
  return [...counts.values()]
    .filter(count => count >= minimum)
    .sort((a, b) => b - a)
    .slice(0, 3);
}

export function summarizeTaskEvidence({ available, bounded, text = '' }, attempt) {
  const signature = classifyTaskFailure(attempt, text);
  const launchFailure = persistenceWarning(attempt.exitReason);
  const launch = {};
  if (attempt.startup) launch.startup = startupEvidence(attempt.startup);
  if (launchFailure) {
    launch.launchFailure = launchFailure;
    // Unlimited launches can have a timed gate. Its fallback may run the
    // command even though Hive Mind never explicitly released the gate.
    const command = String(attempt.command ?? '');
    if (command.includes('/tmp/hive-mind-disk-baseline-') && command.includes('while [ ! -e "$gate" ];') && launchFailure.running === false) launch.taskNeverStarted = true;
  }
  if (!available) return { available, signature, ...launch };
  const output = text
    .split('\n')
    .map(line => line.replace(/^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z +)?(?:\[(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z|WARN|WARNING|ERROR|INFO)\] +)*/, ''))
    .filter(line => !/^\s*(?:[[{}"\]]|[-+]\s)|"\w+"\s*:/.test(line));
  const plainTurns = output.reduce((maximum, line) => Math.max(maximum, Number(/Session num_turns:\s*(\d{1,8})\b/.exec(line)?.[1] ?? 0)), 0);
  const count = pattern => [...text.matchAll(pattern)].length;
  const turns = Math.max(plainTurns, count(/"type"\s*:\s*"turn\.started"/g), count(/"type"\s*:\s*"turn\.completed"/g), count(/"type"\s*:\s*"assistant"/g), Number(/"num_turns"\s*:\s*(\d{1,8})/.exec(text)?.[1] || 0));
  const { child } = readExitMarkers(text);
  if (launchFailure) {
    launch.zeroTurns = turns === 0;
    if (turns || child) delete launch.taskNeverStarted;
  }
  const noChanges = output.some(line => /^(?:\S+Z\s+)?\s*(?:💬 Posted:\s*)?No changes were produced\b/.test(line));
  const event = parseSolveProgressEvent(text);
  const confirmed = attempt.exitCode === 0 && event?.phase === 'finished' && event.decision === 'success' && ['auto-merged', 'mergeable'].includes(event.reason);
  const providerRetries = new Set(output.filter(line => line.includes('responses_retry: retrying response stream'))).size;
  const retries = output.filter(line => /Retry \d+ in .{1,240}\((?:session preserved|resume requested)\b/.test(line)).length;
  const reconnects = output.filter(line => line.includes('Reconnecting... waiting for network')).length;
  // Codex echoes each command on completion. Count one invocation, including
  // argv arrays, without publishing any command content.
  const commands = text
    .split('\n')
    .filter(line => !/"type"\s*:\s*"item\.started"/.test(line))
    .join('\n');
  const repeatedCommands = repeatedCount(commands, /"(?:command|cmd)"\s*:\s*("(?:[^"\\\n]|\\.){1,500}"|\[[^\n]{1,500}?\])/g, 20);
  const repeatedToolCalls = repeatedCount(text, /"type"\s*:\s*"mcp_tool_call"[^\n]{0,200}?("server"\s*:\s*"[^"\n]{1,100}"[^\n]{0,100}?"tool"\s*:\s*"[^"\n]{1,200}"[^\n]{0,100}?"arguments"\s*:\s*\{[^{}\n]{0,300}\})/g, 20);
  const repeatedMessages = repeatedCount(text, /"type"\s*:\s*"(?:agent_message|text)"[^\n]{0,200}?"text"\s*:\s*"((?:[^"\\\n]|\\.){1,300})"/g, 10);
  return { available, bounded, signature, ...launch, ...(child && { child }), ...(hasCodexUpdateFailure(text) && { codexUpdateFailed: true }), turns, noChanges, ...(providerRetries && { providerRetries }), ...(confirmed && { confirmedSuccess: true }), possibleFalseSuccess: attempt.exitCode === 0 && !confirmed && (noChanges || (turns >= 1 && turns <= 2)), retries, reconnects, repeatedCommands, repeatedToolCalls, repeatedMessages };
}
