#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupStdioLogInterceptor } from '../lib.mjs';
import { resolveBotStateDir } from '../lib/sessions/store.mjs';
import { commandParser } from '../x-bot/lib/commands.mjs';
import { isId, xClient } from '../x-bot/lib/api.mjs';

setupStdioLogInterceptor();
const { values } = parseArgs({
  options: {
    'use-orchestrator': { type: 'string' },
    'poll-interval': { type: 'string' },
    'dry-run': { type: 'boolean' },
    'check-config': { type: 'boolean' },
    version: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(`Experimental X bot (Proof of Concept)
Usage: hive-x-bot [options]
  --use-orchestrator HOST:PORT   Solve API (default 127.0.0.1:8080)
  --poll-interval SECONDS        Delay between polls (default 60)
  --dry-run                      Read mentions and preview without enqueuing or replying
  --check-config                 Validate configuration offline and exit
Set X_BOT_ENABLED=true, X_BOT_ID, X_BOT_USERNAME and X_ACCESS_TOKEN
(OAuth 2.0 user context). Restrict access with X_ALLOWED_USERS and X_ALLOWED_REPOS.`);
} else if (values.version) {
  console.log(await (await import('../lib/version/index.mjs')).getVersion());
} else {
  try {
    for (const [key, value] of Object.entries(parseEnv(await readFile('.env', 'utf8')))) process.env[key] ??= value;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { LenvReader } = await import('../lib/config/lenv-reader.mjs');
  try {
    await new LenvReader({ strict: true }).config({ override: true, quiet: true });
  } catch {
    // Parser diagnostics may contain credentials from the offending line.
    throw new Error('Invalid or unreadable .lenv configuration');
  }
  if (process.env.X_BOT_ENABLED !== 'true') {
    console.log('[x-bot] Disabled. Set X_BOT_ENABLED=true to opt in.');
    if (values['check-config']) process.exitCode = 1;
  } else {
    await run(process.env);
  }
}

async function run(env) {
  const botId = env.X_BOT_ID;
  const sinceId = env.X_SINCE_ID;
  const dryRun = values['dry-run'] || env.X_DRY_RUN === 'true';
  const interval = values['poll-interval'] ?? env.X_POLL_INTERVAL ?? '60';
  const seconds = Number(interval);
  if (!/^\d+$/.test(interval) || seconds < 1 || seconds > 2147483) throw new Error('Invalid X polling interval');
  if (sinceId !== undefined && !isId(sinceId)) throw new Error('Invalid X_SINCE_ID');
  const x = xClient({ botId, token: env.X_ACCESS_TOKEN });
  const parse = commandParser(env);
  const endpoint = values['use-orchestrator'] ?? env.X_USE_ORCHESTRATOR ?? `127.0.0.1:${env.HIVE_ORCHESTRATOR_PORT || 8080}`;
  const { connect, clientFor } = await import('../orchestrator/lib/client.mjs');
  const client = endpoint === 'local' ? null : clientFor(endpoint);
  if (values['check-config']) return;

  const { openPoller } = await import('../x-bot/lib/poller.mjs');
  const poller = await openPoller({ directory: resolveBotStateDir(env), botId, sinceId, dryRun, x, parse, connect: () => client ?? connect(endpoint) });
  console.log(`[x-bot] Experimental bot running, polling every ${seconds}s${dryRun ? ' (dry run)' : ''}`);
  for (;;) {
    try {
      await poller.poll();
    } catch (error) {
      console.error(`[x-bot] Poll failed: ${error.message}`);
    }
    await sleep(seconds * 1000);
  }
}
