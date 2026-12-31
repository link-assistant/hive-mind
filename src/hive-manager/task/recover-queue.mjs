import { parseUrl as parseGitHubUrl } from '../../lib/git-hosting/urls.mjs';
import { SOLVE_COMMAND_NAMES } from '../../lib/telegram/solve/command.mjs';
import { parseTelegramCommandPrefix } from '../../lib/telegram/messages/telegram-command-text.mjs';
import { parseArgs } from 'node:util';

import { readBoundedFile } from '../lib/files.mjs';

const usage = `Usage: hive-manager tasks recover-queue --previous LOG [--current LOG] [--include-commands]
       hive-manager tasks recover-queue --session SESSION [--apply]
List requests from the last verbose bot run that never started, excluding queue IDs confirmed in the current run. Check unresolved matches against the durable store before replay.
Use --include-commands to include matching original Telegram text for local review.
`;
const queueCommands = new Set([...SOLVE_COMMAND_NAMES, 'fix', 'task', 'after', 'enqueue', 'hive']);
const prefix = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?\[VERBOSE\] /;
const lifecycle = /^\/queue: (Enqueued|Waiting for dependencies|Starting|Cancelled queued item|Cancelled waiting item|Rejected queued item|Failed waiting item): \[(solve-[\w-]+)\] (\S+) \([a-z]+\)(?: (?:to|from) ([\w-]+) queue\b)?/;
const rawCommand = /^\/[\w-]+(?:@[\w_]+)? raw text: (\/[\w-]+(?:@[\w_]+)?[ \t]+(\S+)[^\r\n]*)$/;

function targetUrl(input) {
  const parsed = parseGitHubUrl(input);
  return parsed.valid && ['repo', 'issue', 'pull'].includes(parsed.type) ? parsed.canonical : null;
}

async function queueFromFile(path, label) {
  const log = await readBoundedFile(path, 16 * 1024 * 1024, label);
  const entries = new Map();
  const started = new Map();
  const warnings = [];
  const commands = new Map();
  let hasStartup = false;
  for (const text of log.toString('utf8').split(/\r?\n/)) {
    if (!prefix.test(text)) continue;
    const line = text.replace(prefix, '');
    if (line === '/queue: SolveQueue initialized with separate tool queues') {
      warnings.length = 0;
      entries.clear();
      started.clear();
      commands.clear();
      hasStartup = true;
    }
    if (!hasStartup) continue;
    const raw = rawCommand.exec(line);
    if (raw) {
      if (!queueCommands.has(parseTelegramCommandPrefix(raw[1])?.command)) continue;
      const url = raw[1]
        .split(/\s+/)
        .filter(word => /^https?:/.test(word))
        .map(targetUrl)
        .find(Boolean);
      if (url) {
        const key = url.toLowerCase();
        if (!commands.has(key)) commands.set(key, []);
        commands.get(key).push(raw[1]);
      } else warnings.push('Unparsed command target');
      continue;
    }
    if (line.startsWith('/queue: Starting directly: ')) {
      const url = targetUrl(line.slice('/queue: Starting directly: '.length));
      if (url) started.set(Symbol(), { url, command: commands.get(url.toLowerCase())?.shift() });
      else warnings.push('Unparsed direct start');
      continue;
    }
    const event = lifecycle.exec(line);
    if (!event) {
      if (/^\/queue: (Enqueued|Starting|Waiting for dependencies|Cancelled queued item|Cancelled waiting item|Rejected queued item|Failed waiting item):/.test(line)) warnings.push('Unparsed queue event');
      continue;
    }
    const [, action, id, input, tool] = event;
    const url = targetUrl(input);
    if (!url) {
      warnings.push('Unparsed target for ' + id);
      continue;
    }
    const key = url.toLowerCase();
    if (action === 'Enqueued' || action === 'Waiting for dependencies') {
      const entry = { id, url, tool: tool ?? null, waitingForDependencies: action === 'Waiting for dependencies' };
      entry.command = entries.get(id)?.command ?? commands.get(key)?.shift() ?? null;
      entries.set(id, entry);
    } else {
      started.set(id, { ...(entries.get(id) ?? { id, url, tool }), stopped: action !== 'Starting' });
      entries.delete(id);
    }
  }
  if (!hasStartup) throw new Error(`The ${label} needs the verbose queue startup line to identify a complete bot run.`);
  return { entries, started, warnings };
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, session: { type: 'string' }, apply: { type: 'boolean' }, previous: { type: 'string' }, current: { type: 'string' }, 'include-commands': { type: 'boolean' } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (values.session && !values.previous && !values.current) {
    const { createBotStateStore } = await import('../../lib/telegram/state/state-store.mjs');
    const { recoverInterruptedStart } = await import('../../lib/telegram/state/interrupted-start.mjs');
    const store = createBotStateStore();
    const result = await recoverInterruptedStart({ dir: store.paths.dir, snapshot: await store.read(), session: values.session, apply: values.apply });
    console.log(JSON.stringify(result));
    if (values.apply && result.blocker) process.exitCode = 1;
    return;
  }
  if (values.apply || values.session) throw new Error(usage);
  if (!values.previous) throw new Error('Supply the previous verbose bot log with --previous LOG.');
  const previous = await queueFromFile(values.previous, 'previous log');
  const seen = new Map();
  const warnings = previous.warnings;
  if (values.current) {
    const current = await queueFromFile(values.current, 'current log');
    warnings.push(...current.warnings);
    for (const [id, item] of [...current.started, ...current.entries]) seen.set(id, item);
  }
  const pending = [];
  const unresolved = [];
  // An identical URL (even with identical flags) is not proof of identity.
  // Never consume one possible match on behalf of an arbitrary prior request.
  const candidates = new Map();
  for (const [id, item] of seen) {
    if (item.stopped || previous.entries.has(id)) continue;
    const key = item.url.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(item);
  }
  for (const entry of previous.entries.values()) {
    const key = entry.url.toLowerCase();
    const compatible = other => (!entry.tool || !other.tool || entry.tool === other.tool) && (!entry.command || !other.command || entry.command === other.command);
    const current = seen.get(entry.id);
    if (current && current.url.toLowerCase() === key && compatible(current)) continue;
    const uncertain = current || candidates.get(key)?.some(compatible);
    if (uncertain) warnings.push((current ? 'Conflicting queue ID ' : 'Possible match under a different ID for ') + entry.id);
    if (!values['include-commands']) delete entry.command;
    if (uncertain) unresolved.push(entry);
    else pending.push(entry);
  }
  process.stdout.write(`${JSON.stringify({ comparedCurrentRun: Boolean(values.current), pending, unresolved, warnings, complete: false }, null, 2)}\n`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
