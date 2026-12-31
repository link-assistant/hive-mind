// Bounded loopback benchmark. Includes client CPU and memory.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import console from 'node:console';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { credentials } from '../tests/helpers/issue-4468-certificates.mjs';
import { metricsServer, requestMetrics } from '../src/host-metrics/network.mjs';

const cwd = await mkdtemp(join(tmpdir(), 'metrics-'));
let server;
try {
  const { client, config } = await credentials(cwd);
  server = metricsServer(config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  client.port = server.address().port;
  await delay(2000);
  for (const requests of [0, 40]) {
    const start = process.hrtime.bigint();
    const cpu = process.cpuUsage();
    if (!requests) await delay(25000);
    for (let i = 0; i < requests; i++) await requestMetrics(client, i % 2 === 0);
    const { user, system } = process.cpuUsage(cpu);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    const history = await requestMetrics(client, true);
    console.log({ requests, elapsedMs, cpuPercent: (user + system) / (10 * elapsedMs), peakRSSKiB: process.resourceUsage().maxRSS, samples: history.length, bytes: Buffer.byteLength(JSON.stringify(history.at(-1))), historyBytes: Buffer.byteLength(JSON.stringify(history)) });
  }
} finally {
  server?.close();
  await rm(cwd, { recursive: true, force: true });
}
