import { parseUrl as parseGitHubUrl } from '../../lib/git-hosting/urls.mjs';
import { parseArgs } from 'node:util';

import { readBoundedFile } from '../lib/files.mjs';

const usage = `Usage: hive-manager tasks recover-queue --previous LOG [--current LOG] [--include-commands]
List requests from the last verbose bot run that never started, excluding requests already queued or started in the current run.
Use --include-commands to include matching original Telegram text for local review.
`;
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
      if (/^\/queue: (Enqueued|Starting|Waiting for dependencies):/.test(line)) warnings.push('Unparsed queue event');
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
      started.set(id, entries.get(id) ?? { id, url, tool });
      entries.delete(id);
    }
  }
  if (!hasStartup) throw new Error(`The ${label} needs the verbose queue startup line to identify a complete bot run.`);
  return { entries, started, warnings };
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, previous: { type: 'string' }, current: { type: 'string' }, 'include-commands': { type: 'boolean' } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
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
  for (const id of previous.entries.keys()) if (seen.delete(id)) previous.entries.delete(id);
  for (const entry of previous.entries.values()) {
    const same = [...seen].find(([, other]) => other.url.toLowerCase() === entry.url.toLowerCase() && (!other.tool || other.tool === entry.tool) && (other.command ?? null) === entry.command);
    if (same) {
      seen.delete(same[0]);
      if (!entry.command) warnings.push('Possible match without command evidence for ' + entry.id);
      continue;
    }
    if (!values['include-commands']) delete entry.command;
    pending.push(entry);
  }
  process.stdout.write(`${JSON.stringify({ comparedCurrentRun: Boolean(values.current), pending, warnings, complete: false }, null, 2)}\n`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
