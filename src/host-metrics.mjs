#!/usr/bin/env node
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cpuProbe, hostDisk, inContainer, memoryProbe, probes, snapshotPath } from './lib/resources/resource-probes.mjs';

import { commands, manage } from './host-metrics/manage.mjs';

if (commands.includes(process.argv[2])) {
  try {
    await manage(process.argv[2]);
  } catch (error) {
    console.error('Host metrics unavailable:', error instanceof SyntaxError ? 'Invalid configuration' : error.message);
    process.exitCode = 1;
  }
} else {
  if (inContainer) throw new Error('Run host-metrics on the host outside Docker');
  const path = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || snapshotPath);
  const io = probes('host', process.argv.includes('--verbose'));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const once = process.argv.includes('--once');
  do {
    const snapshot = { timestamp: Date.now() };
    for (const [key, probe] of Object.entries({ cpu: cpuProbe, memory: memoryProbe, disk: () => hostDisk(io, dirname(path)) })) {
      try {
        snapshot[key] = await probe(io);
      } catch {
        console.error('Host probe unavailable:', key);
      }
    }
    const temp = path + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(snapshot), { mode: 0o644, flag: 'wx' });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (once) throw error;
      console.error('Host snapshot write failed, retrying', path, error.code);
    }
    if (!once) await delay(10000);
  } while (!once);
}
