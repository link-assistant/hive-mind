import { inspect, localDocker, executionId } from './storage/lib/docker.mjs';
import { performance } from 'node:perf_hooks';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

function read(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

export function processSample(stat, cgroup, wait, expectedPid) {
  const pid = /^([1-9]\d*) \(/.exec(stat)?.[1];
  if (!pid || (expectedPid !== undefined && Number(pid) !== expectedPid) || stat.lastIndexOf(') ') <= stat.indexOf('(')) return null;
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (!/^[A-Za-z]$/.test(fields[0]) || ![fields[11], fields[12], fields[19]].every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) return null;
  const ticks = Number(fields[11]) + Number(fields[12]);
  const start = Number(fields[19]);
  if (!Number.isSafeInteger(ticks)) return null;
  return { ticks, start, container: cgroup.match(/(?:^|[-/])([a-f0-9]{64})(?:\.scope)?$/m)?.[1] ?? null, blockedOutput: /pipe_write|sock_alloc_send|sk_stream_wait_memory|unix_stream_sendmsg|tty_write/.test(wait), uninterruptible: fields[0] === 'D' };
}

function snapshot() {
  const rows = new Map();
  const pids = readdirSync('/proc').filter(p => /^\d+$/.test(p));
  let skipped = Math.max(0, pids.length - 16384);
  for (const pid of pids.slice(0, 16384)) {
    const base = '/proc/' + pid;
    const before = processSample(read(base + '/stat'), '', '', Number(pid));
    const cgroup = read(base + '/cgroup');
    const wait = read(base + '/wchan');
    const row = processSample(read(base + '/stat'), cgroup, wait, Number(pid));
    if (row && before?.start === row.start && cgroup && wait) rows.set(Number(pid), row);
    else skipped++;
  }
  return { rows, skipped };
}

export function privateReport(dir, kind, data) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, kind + '-' + Date.now() + '.json'), JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}

async function main() {
  const [socket, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: { seconds: { type: 'string', default: '3' }, top: { type: 'string', default: '10' }, 'hog-percent': { type: 'string', default: '90' }, 'hog-minutes': { type: 'string', default: '30' }, 'average-percent': { type: 'string', default: '80' }, 'report-dir': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return console.log('deploy host-report [--seconds 1..30] [--top 1..100] [--hog-percent N] [--average-percent N] [--hog-minutes N] [--report-dir DIR]');
  if (process.platform !== 'linux') throw new Error('Linux required');
  for (const [key, max] of Object.entries({ seconds: 30, top: 100, 'hog-percent': 10000, 'hog-minutes': 525600, 'average-percent': 10000 })) {
    if (!/^[1-9]\d*$/.test(values[key]) || Number(values[key]) > max) throw new Error('Invalid threshold');
  }
  const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  if (!Number.isSafeInteger(hz) || hz <= 0) throw new Error('Invalid clock tick rate');
  const first = snapshot();
  const begin = performance.now();
  await sleep(Number(values.seconds) * 1000);
  const last = snapshot();
  const seconds = (performance.now() - begin) / 1000;
  const uptime = Number(read('/proc/uptime').split(' ')[0]);
  if (!(uptime > 0 && Number.isFinite(uptime))) throw new Error('Unknown host uptime');
  let skipped = first.skipped + last.skipped;
  const rows = [];
  const totals = new Map();
  for (const [pid, row] of last.rows) {
    const before = first.rows.get(pid);
    if (!before || before.start !== row.start || before.container !== row.container || before.ticks > row.ticks || row.start >= uptime * hz) {
      skipped++;
      continue;
    }
    const age = uptime - row.start / hz;
    const cpu = Math.round((100 * (row.ticks - before.ticks)) / hz / seconds);
    const average = Math.round((100 * row.ticks) / hz / age);
    const hog = cpu >= Number(values['hog-percent']) && age >= 60 * Number(values['hog-minutes']) && average >= Number(values['average-percent']);
    const { container, blockedOutput, uninterruptible } = row;
    totals.set(container, (totals.get(container) ?? 0) + cpu);
    rows.push({ pid, container, cpu, average, hog, blockedOutput, uninterruptible });
  }
  rows.sort((a, b) => b.cpu - a.cpu);
  const containersWithCpu = [...totals.keys()].filter(Boolean);
  const ids = containersWithCpu.slice(0, 100);
  const tasks = [];
  if (ids.length) {
    try {
      const containers = await inspect(localDocker(socket), ids, { ms: 5000 });
      for (const { id, execution } of containers) {
        if (executionId.test(execution)) tasks.push({ execution, container: id, cpu: totals.get(id) });
      }
    } catch {
      // Docker may be down or a sampled task may already have exited.
      tasks.push({ unavailable: true });
    }
  }
  const report = { tasks, seconds, processes: rows.length, top: rows.slice(0, Number(values.top)), alerts: rows.filter(r => r.hog || r.blockedOutput || r.uninterruptible).slice(0, 100), cpuByContainer: Object.fromEntries(totals) };
  if (skipped || ids.length < containersWithCpu.length || !rows.length || tasks.some(task => task.unavailable)) report.partial = { skippedSamples: skipped, uninspectedContainers: containersWithCpu.length - ids.length };
  if (values['report-dir']) privateReport(values['report-dir'], 'host', report);
  console.log(JSON.stringify(report));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error('Host report failed. Check Linux access and options.');
    process.exitCode = 1;
  });
