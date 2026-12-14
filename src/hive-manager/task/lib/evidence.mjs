import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { classifyTaskFailure, hasCodexUpdateFailure } from '../../../task-failure-signature.lib.mjs';
import { readSessionLogLine } from '../../../session-log-evidence.lib.mjs';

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
  return mostRepeated(counts, minimum);
}

function mostRepeated(counts, minimum) {
  return [...counts.values()]
    .filter(count => count >= minimum)
    .sort((a, b) => b - a)
    .slice(0, 3);
}

function codexActivity(lines) {
  let turns = 0;
  let turnStarted = false;
  let hasCommands = false;
  const commandStarts = new Set();
  const commandCounts = new Map();
  for (const raw of lines) {
    const { message, stream } = readSessionLogLine(raw);
    if (stream === 'STDERR' || !message.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(message);
    } catch {
      continue;
    }
    if (event.type === 'thread.started') {
      turnStarted = false;
      commandStarts.clear();
    } else if (event.type === 'turn.started') {
      turns++;
      turnStarted = true;
    } else if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      // The excerpt can start in the middle of a turn.
      if (!turnStarted) turns++;
      turnStarted = false;
    }
    if (event.type !== 'item.started' && event.type !== 'item.completed') continue;
    const { type, id, command } = event.item || {};
    if (type !== 'command_execution' || typeof id !== 'string' || typeof command !== 'string' || !command) continue;
    hasCommands = true;
    if (event.type === 'item.completed' && commandStarts.delete(id)) continue;
    if (event.type === 'item.started') commandStarts.add(id);
    if (commandCounts.size < 4096 || commandCounts.has(command)) commandCounts.set(command, (commandCounts.get(command) || 0) + 1);
  }
  return { turns, repeatedCommands: hasCommands ? mostRepeated(commandCounts, 2) : null };
}

export function summarizeTaskEvidence({ available, bounded, text = '' }, attempt) {
  const signature = classifyTaskFailure(attempt, text);
  if (!available) return { available, signature };
  const lines = text.split('\n');
  const codex = codexActivity(lines);
  const output = lines.filter(line => !/^\s*(?:[[{}"\]]|[-+]\s)|"\w+"\s*:/.test(line));
  const turns = output.reduce((maximum, line) => Math.max(maximum, Number(/Session num_turns:\s*(\d{1,8})\b/.exec(line)?.[1] ?? 0)), codex.turns);
  const noChanges = output.some(line => /^(?:\S+Z\s+)?\s*(?:💬 Posted:\s*)?No changes were produced\b/.test(line));
  const retries = output.filter(line => /Retry \d+ in .{1,240}\((?:session preserved|resume requested)\b/.test(line)).length;
  const reconnects = output.filter(line => line.includes('Reconnecting... waiting for network')).length;
  const repeatedCommands = codex.repeatedCommands ?? repeatedCount(text, /"(?:command|cmd)"\s*:\s*"((?:[^"\\\n]|\\.){1,500})"/g, 20);
  const repeatedToolCalls = repeatedCount(text, /"type"\s*:\s*"mcp_tool_call"[^\n]{0,200}?("server"\s*:\s*"[^"\n]{1,100}"[^\n]{0,100}?"tool"\s*:\s*"[^"\n]{1,200}"[^\n]{0,100}?"arguments"\s*:\s*\{[^{}\n]{0,300}\})/g, 20);
  const repeatedMessages = repeatedCount(text, /"type"\s*:\s*"agent_message"[^\n]{0,200}?"text"\s*:\s*"((?:[^"\\\n]|\\.){1,300})"/g, 10);
  return { available, bounded, signature, ...(hasCodexUpdateFailure(text) && { codexUpdateFailed: true }), turns, noChanges, possibleFalseSuccess: attempt.exitCode === 0 && (noChanges || (turns >= 1 && turns <= 2)), retries, reconnects, repeatedCommands, repeatedToolCalls, repeatedMessages };
}
