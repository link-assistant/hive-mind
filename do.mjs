#!/usr/bin/env node
import { setTimeout, clearTimeout } from 'node:timers';
import process from 'node:process';
import console from 'node:console';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createJsonStreamScanner } from './src/lib/runtime/json-stream.mjs';
import { createClaudePrintTurnTracker, assessClaudeTurnCompletion } from './src/lib/agents/claude/runtime/print-turn.mjs';
const { getLinoYargsFactory, hideBin, parseCliArgumentsWithLino } = await import('./src/lib/cli/arguments.mjs');

// Configure command line arguments - prompt as positional argument
const createDoYargsConfig = yargsInstance =>
  yargsInstance
    .usage('Usage: $0 <prompt>')
    .command('$0 <prompt>', 'Send a prompt to Claude', yargs =>
      yargs.positional('prompt', {
        type: 'string',
        description: 'The prompt to send to Claude',
      })
    )
    .demandCommand(1, 'The prompt is required')
    .help('h')
    .alias('h', 'help');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  const helpYargs = createDoYargsConfig(getLinoYargsFactory()(hideBin(process.argv)));
  helpYargs.showHelp();
  process.exit(0);
}

const argv = parseCliArgumentsWithLino({
  argv: process.argv,
  commandName: 'do.mjs',
  createYargsConfig: createDoYargsConfig,
  positionalAliases: ['prompt'],
});

const prompt = argv.prompt || argv._[0];

const claudePath = process.env.CLAUDE_PATH || 'claude';

async function run() {
  const tracker = createClaudePrintTurnTracker();
  const scanner = createJsonStreamScanner();
  let valid = true;
  let finished = false;
  const child = spawn(claudePath, ['-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--append-system-prompt', 'Code changes should be tested before finishing the work, preferably with automated tests.', '--model', 'sonnet', '--', prompt], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped;
  let escalation;
  const stop = signal => {
    if (stopped) return;
    stopped = signal;
    child.kill(signal);
    escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
    escalation.unref();
  };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const observe = events => {
    for (const { type, value } of events) {
      if (type !== 'json' || typeof value?.type !== 'string') {
        valid = false;
        continue;
      }
      console.log(JSON.stringify(value, null, 2));
      if (value.parent_tool_use_id) continue;
      tracker.observeEvent(value);
      if (value.type === 'assistant' || value.type === 'user') finished = false;
      if (value.type === 'result') finished = value.subtype === 'success' && value.is_error === false;
    }
  };
  try {
    child.stdout.setEncoding('utf8').on('data', chunk => observe(scanner.write(chunk)));
    let tail = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      process.stderr.write(chunk);
      tracker.observeStderr(tail + chunk);
      tail = (tail + chunk).slice(-256);
    });
    const failed = () => {
      valid = false;
      terminate();
    };
    child.stdout.once('error', failed);
    child.stderr.once('error', failed);
    const [code, signal] = await once(child, 'close');
    observe(scanner.flush());
    if (stopped || signal || code !== 0) {
      console.error('Claude stopped with', stopped || signal || code);
      return code || 1;
    }
    if (!valid || !finished || assessClaudeTurnCompletion(tracker.snapshot()).incomplete) {
      console.error('Claude completion is unconfirmed. Inspect the session before retrying.');
      return 1;
    }
    return 0;
  } finally {
    clearTimeout(escalation);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
try {
  process.exitCode = await run();
} catch (error) {
  console.error('Claude process failed', error.code ?? error.name);
  process.exitCode = 1;
}
