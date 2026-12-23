#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setupStdioLogInterceptor } from '../lib.mjs';

setupStdioLogInterceptor();

const { values } = parseArgs({
  options: {
    'api-port': { type: 'string' },
    'api-hostname': { type: 'string' },
    port: { type: 'string' },
    hostname: { type: 'string' },
    upstream: { type: 'string', multiple: true },
    'idle-seconds': { type: 'string', default: '0' },
    'telegram-sidecar': { type: 'boolean' },
    verbose: { type: 'boolean', short: 'v' },
    version: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(`Usage: orchestrator [options]
  --api-hostname HOST   Listen on this address (default 127.0.0.1)
  --api-port PORT       Listen on this port (default 8080)
  --upstream HOST:PORT  Balance across peers (repeatable)
  --telegram-sidecar    Run the Telegram bot in its own container
  --idle-seconds N      Exit after N idle seconds (default 0, stay online)
  --verbose             Trace queue decisions
Set HIVE_ORCHESTRATOR_TOKEN for authenticated requests. Required off loopback.`);
} else if (values.version) {
  console.log(await (await import('../lib/version/index.mjs')).getVersion());
} else {
  const port = Number(values['api-port'] ?? values.port ?? process.env.HIVE_ORCHESTRATOR_PORT ?? 8080);
  const hostname = values['api-hostname'] ?? values.hostname ?? '127.0.0.1';
  const idleSeconds = Number(values['idle-seconds']);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(idleSeconds) || idleSeconds < 0) throw new Error('Invalid API port or idle duration');
  const telegram = values['telegram-sidecar'];
  const token = process.env.HIVE_ORCHESTRATOR_TOKEN || (telegram ? randomUUID() : undefined);
  const { serve } = await import('../orchestrator/lib/server.mjs');
  const service = await serve({ hostname, port, token, upstreams: values.upstream, verbose: values.verbose, idleSeconds });
  console.log(`[orchestrator] Listening on ${service.address}`);
  process.once('SIGINT', service.close);
  process.once('SIGTERM', service.close);
  if (telegram) {
    try {
      const { startTelegram } = await import('../orchestrator/lib/sidecar.mjs');
      await startTelegram(service, token);
    } catch (error) {
      service.close();
      throw error;
    }
  }
}
