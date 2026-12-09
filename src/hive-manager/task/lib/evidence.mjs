import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { classifyTaskFailure, findChildToolExit, isUserStopped } from '../../../task-failure-signature.lib.mjs';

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
    return { available: true, bounded: offset > start, text };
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

// Issue #4261: Claude stream-json events are pretty-printed over many lines,
// so line filters saw neither turns nor messages. Every event starts with `{`
// in column 0, and a compact event is one such line. Consecutive assistant
// events that share a message id belong to one API turn. The result event
// reports num_turns, but a killed session never writes one.
const claudeTextBlock = /"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\\n]|\\.){1,300})"/g;

export function claudeStreamEvidence(text = '') {
  let resultTurns = 0;
  let assistantTurns = 0;
  let previousId;
  const messages = [];
  // Docker and solver logs prefix each line with timestamps and a level.
  const plain = text.replace(/^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?(?:\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[[A-Z]+\] )?/gm, '');
  for (const event of plain.split(/^(?=\{)/m)) {
    const type = /^\{\s*"type"\s*:\s*"(assistant|result)"/.exec(event)?.[1];
    if (type === 'result') resultTurns = Math.max(resultTurns, Number(/"num_turns"\s*:\s*(\d{1,8})\b/.exec(event)?.[1] ?? 0));
    if (type !== 'assistant') continue;
    const id = /"id"\s*:\s*"([^"\n]{1,200})"/.exec(event)?.[1];
    if (!id || id !== previousId) assistantTurns++;
    previousId = id;
    for (const match of event.matchAll(claudeTextBlock)) if (messages.length < 65_536) messages.push(match[1]);
  }
  return { resultTurns, assistantTurns, messages };
}

function repeatedValues(values, minimum) {
  const counts = new Map();
  for (const value of values) if (counts.size < 4096 || counts.has(value)) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.values()].filter(count => count >= minimum);
}

export function summarizeTaskEvidence({ available, bounded, text = '' }, attempt) {
  const signature = classifyTaskFailure(attempt, text);
  const stopped = isUserStopped(attempt, text) ? { stoppedByUser: true } : {};
  if (!available) return { available, signature, ...stopped };
  const output = text.split('\n').filter(line => !/^\s*(?:[[{}"\]]|[-+]\s)|"\w+"\s*:/.test(line));
  const claude = claudeStreamEvidence(text);
  const streamTurns = Math.max(claude.resultTurns, claude.assistantTurns);
  const turns = output.reduce((maximum, line) => Math.max(maximum, Number(/Session num_turns:\s*(\d{1,8})\b/.exec(line)?.[1] ?? 0)), streamTurns);
  const noChanges = output.some(line => /^(?:\S+Z\s+)?\s*(?:💬 Posted:\s*)?No changes were produced\b/.test(line));
  const retries = output.filter(line => /Retry \d+ in .{1,240}\(session preserved\b/.test(line)).length;
  const reconnects = output.filter(line => line.includes('Reconnecting... waiting for network')).length;
  const repeatedCommands = repeatedCount(text, /"(?:command|cmd)"\s*:\s*"((?:[^"\\\n]|\\.){1,500})"/g, 20);
  const repeatedToolCalls = repeatedCount(text, /"type"\s*:\s*"mcp_tool_call"[^\n]{0,200}?("server"\s*:\s*"[^"\n]{1,100}"[^\n]{0,100}?"tool"\s*:\s*"[^"\n]{1,200}"[^\n]{0,100}?"arguments"\s*:\s*\{[^{}\n]{0,300}\})/g, 20);
  const codexMessages = repeatedCount(text, /"type"\s*:\s*"agent_message"[^\n]{0,200}?"text"\s*:\s*"((?:[^"\\\n]|\\.){1,300})"/g, 10);
  const repeatedMessages = [...codexMessages, ...repeatedValues(claude.messages, 10)].sort((a, b) => b - a).slice(0, 3);
  const childExit = attempt.exitCode === 1 ? findChildToolExit(text) : undefined;
  const wrappedChild = childExit && childExit.exitCode !== 1 ? { childExit } : {};
  return { available, bounded, signature, turns, noChanges, possibleFalseSuccess: attempt.exitCode === 0 && (noChanges || (turns >= 1 && turns <= 2)), retries, reconnects, repeatedCommands, repeatedToolCalls, repeatedMessages, ...wrappedChild, ...stopped };
}
