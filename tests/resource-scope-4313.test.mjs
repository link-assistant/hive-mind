/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inContainer, cpuCapacity, cpuTime, filesystem, linuxTicks, macAvailable, memoryProbe, parseLoad, storage } from '../src/lib/resources/resource-probes.mjs';
import { selectDisk, snapshotMetric } from '../src/lib/resources/resource-scope.mjs';
import { getLimitCache, resetLimitCache, formatUsageMessage } from '../src/lib/limits/index.mjs';
import { checkSystemResources } from '../src/lib/telegram/solve/queue.throttling.mjs';
import { QUEUE_CONFIG } from '../src/lib/queue/config.mjs';

const GiB = 2 ** 30;
const docker = {
  command: async (...args) => {
    if (args[0] === 'df') return 'overlay 474096640 51276800 398663680 12% /';
    if (args[1] === 'info') return '/var/lib/docker';
    return 'Images|38.44GB\nContainers|5.757GB\nLocal Volumes|0B\nBuild Cache|40.32MB';
  },
};

test('APFS and Docker writable layer remain independent in both display modes', async () => {
  const disk = await filesystem({ command: async () => '/dev/disk3s5 482797652 390187440 60673660 87% /System/Volumes/Data' }, '/System/Volumes/Data');
  const snapshot = { timestamp: 0, disk };
  assert.throws(() => snapshotMetric(snapshot, 'disk', 60000));
  const full = await selectDisk(snapshotMetric(snapshot, 'disk', 100), docker, undefined, { container: true });
  assert.equal(full.scope, 'host');
  assert.equal(full.usedPercentage, 87);
  assert.equal(full.reservedBytes, 31936552 * 1024);
  assert.equal(full.freePercentage, (100 * 60673660) / 482797652);
  assert.match(formatUsageMessage(null, full), /Disk space \(host\)[\s\S]*86.5%[\s\S]*57.9 GiB available/);
  const isolated = await selectDisk(snapshot.disk, docker, 'isolated', { container: true });
  assert.equal(isolated.usedBytes, 51276800 * 1024);
  assert.equal(
    Object.values(isolated.components).reduce((a, b) => a + b),
    44237320000
  );
  assert.equal(isolated.totalBytes, 474096640 * 1024);
  assert.equal(isolated.scope, 'docker');
  const fallback = await selectDisk(null, docker, undefined, { container: true });
  assert.equal(fallback.mode, 'isolated');
  assert.match(fallback.warning, /Host disk unavailable/);
  assert.equal(fallback.usedBytes, isolated.usedBytes);
  const missing = await selectDisk(
    null,
    {
      command: async cmd => {
        if (cmd === 'df') throw new Error('ENOENT');
        return '/var/lib/docker';
      },
    },
    undefined,
    { container: true }
  );
  assert.equal(missing.scope, 'unavailable');
  assert.match(formatUsageMessage(null, missing), /Disk reading unavailable/);
});

test('macOS Intel and Apple Silicon pages and load averages', () => {
  assert.equal(macAvailable('page size of 4096 bytes\nPages free: 3.\nPages inactive: 2.\nPages speculative: 1.'), 6 * 4096);
  const available = macAvailable('page size of 16384 bytes\nPages free: 3457.\nPages inactive: 201505.\nPages speculative: 1781.');
  const memory = { ...storage(18 * GiB, 18 * GiB - available, available), scope: 'host' };
  assert.match(formatUsageMessage(null, null, null, null, memory), /RAM \(host\)[\s\S]*82\.5%/);
  const almostFull = storage(10000, 9999, 1);
  assert.match(formatUsageMessage(null, almostFull), /99\.9%/);
  assert.equal(parseLoad(' 2:41 up 39 days, 7:32, 7 users, load averages: 5.27 5.78 5.57').loadAvg5, 5.78);
  assert.equal(parseLoad('{ 4.65 5.49 5.47 }').loadAvg5, 5.49);
});

test('cgroup quotas, cpuset and reclaimable memory', async () => {
  assert.equal(cpuCapacity('200000 100000', '0-11', 12), 2);
  assert.equal(cpuCapacity('max 100000', '1,4-5', 12), 3);
  const files = { meminfo: 'MemTotal: 8388608 kB\nMemAvailable: 5242880 kB', 'memory.max': String(4 * GiB), 'memory.current': String(3 * GiB), 'memory.stat': 'file ' + GiB };
  const io = { read: async path => files[path.split('/').at(-1)] };
  const result = await memoryProbe(io, true, 'linux');
  assert.equal(result.totalBytes, 4 * GiB);
  assert.equal(result.usedRatio, 0.5);
  assert.equal(result.source, 'cgroup');
  files['memory.stat'] += '\nshmem ' + GiB / 2;
  assert.equal((await memoryProbe(io, true, 'linux')).usedRatio, 0.625);
  files['memory.max'] = 'max';
  assert.equal((await memoryProbe(io, true, 'linux')).source, 'VM/namespace');
});

test('queue uses CPU time and enforces disk minimum before one-at-a-time', async t => {
  const cpuLoad = { ...cpuTime(linuxTicks('cpu 10 0 0 10 0'), linuxTicks('cpu 60 0 0 50 10'), 6), loadAvg5: 6.7, scope: 'host' };
  assert.match(formatUsageMessage(null, null, null, cpuLoad), /50%[\s\S]*3\/6 CPU cores used \(5m load avg 6.7\)/);
  const { cpu, disk } = QUEUE_CONFIG.thresholds;
  const previous = [{ ...cpu }, { ...disk }];
  t.after(() => {
    Object.assign(cpu, previous[0]);
    Object.assign(disk, previous[1]);
    resetLimitCache();
  });
  cpu.value = 0.65;
  disk.value = 0.8;
  const cache = getLimitCache();
  cache.set('cpu', { success: true, cpuLoad });
  cache.set('memory', { success: true, memory: { usedRatio: 0.1 } });
  const check = (available, running = 0) => {
    cache.set('disk', { success: true, diskSpace: { ...storage(200 * GiB, 200 * GiB - available, available), scope: 'host' } });
    return checkSystemResources({ recordThrottle() {} }, running);
  };
  disk.strategy = 'enqueue';
  assert.equal((await check(20 * GiB)).ok, false);
  disk.strategy = 'dequeue-one-at-a-time';
  assert.equal((await check(20 * GiB)).ok, true);
  assert.match((await check(20 * GiB, 1)).reasons[0], /host/);
  assert.match((await check(0)).reasons[0], /minimum/);
  assert.equal((await check(100 * GiB, 1)).ok, true);
  const healthy = { ...storage(200 * GiB, 100 * GiB, 100 * GiB), scope: 'host' };
  cache.set('disk', { success: true, diskSpace: { ...healthy, stores: [healthy, { ...storage(GiB, GiB, 0), scope: 'docker' }] } });
  assert.match((await checkSystemResources({ recordThrottle() {} }, 0)).reasons[0], /docker.*minimum/);
});

test('manager imports scoped admission settings and validates them', async () => {
  const { convertLegacyProfile } = await import('../src/hive-manager/legacy-profile.mjs');
  const bot = 'HIVE_TELEGRAM_BOT_CONFIGURATION: "\nTELEGRAM_BOT_TOKEN: test\nTELEGRAM_ALLOWED_CHATS: 1\n"\n';
  const settings = ['HIVE_MIND_RESOURCE_SCOPE: docker', 'HIVE_MIND_DISK_USAGE_MODE: isolated', 'HIVE_MIND_DISK_STRATEGY: dequeue-one-at-a-time', 'HIVE_MIND_MIN_DISK_SPACE_MB: 256'];
  assert.equal(convertLegacyProfile(bot + settings.join('\n'))['queue.env'], settings.join('\n').replaceAll(': ', '=') + '\n');
  for (const setting of settings) assert.throws(() => convertLegacyProfile(bot + setting.split(':')[0] + ': invalid'));
});

test('reject inconsistent snapshots and malformed CPU inputs', () => {
  assert.throws(() => snapshotMetric({ timestamp: 1, memory: { totalBytes: 100, usedBytes: 20, availableBytes: 30 } }, 'memory', 2));
  assert.throws(() => cpuCapacity('max 100000', '', 12));
  assert.deepEqual(parseLoad('2:41 up 39 days'), {});
});

test('Docker socket preflight uses labelled host space if daemon path is hidden', async () => {
  const { checkDockerDiskSpace } = await import('../src/lib/docker/disk-space.mjs');
  const getDollar = async () => () => async () => ({ code: 1, stdout: '' });
  const result = await checkDockerDiskSpace(false, {
    getDollar,
    containerized: true,
    readStores: async () => ({
      stores: [
        { availableBytes: 3 * GiB, freeScope: 'host state volume' },
        { availableBytes: 10 * GiB, freeScope: 'docker' },
      ],
    }),
  });
  assert.equal(result.availableGiB, 3);
  assert.match(result.dataRoot, /host state volume/);
});

test('expired cached host data cannot extend the snapshot lifetime', async t => {
  const { getCachedMemoryInfo } = await import('../src/lib/limits/index.mjs');
  t.after(resetLimitCache);
  const stale = { success: true, memory: { scope: 'host', expiresAt: Date.now() - 1 } };
  getLimitCache().set('memory', stale);
  assert.notEqual(await getCachedMemoryInfo(), stale);
});

test('a verified Docker Desktop state bind supplies APFS figures only for the local container', async () => {
  const id = 'a'.repeat(64);
  const directory = '/app/.hive-mind';
  const options = { container: true, directory, env: {} };
  let mount = 'bind';
  const io = {
    read: async path => (path === '/etc/hostname' ? id.slice(0, 12) : '32 1 8:0 /data ' + directory + ' rw - virtiofs shared rw'),
    command: async (...args) => {
      if (args[1] === 'inspect') return id + '\n' + mount + ' ' + directory;
      if (args.at(-1) === directory) return 'share 482797652 390187440 60673660 87% ' + directory;
      return docker.command(...args);
    },
  };
  const local = await selectDisk(null, io, undefined, options);
  assert.equal(local.freeScope, 'host bind');
  assert.equal(local.reservedBytes, 31936552 * 1024);
  assert.equal(local.stores[1].availableBytes, 398663680 * 1024);
  for (const env of [{ DOCKER_HOST: 'tcp://remote' }, { DOCKER_CONTEXT: 'remote' }]) {
    assert.equal((await selectDisk(null, io, undefined, { ...options, env })).scope, 'docker');
  }
  mount = 'volume';
  assert.equal((await selectDisk(null, io, undefined, options)).scope, 'docker');
});
test('macOS memory probe uses the native command fixture', async () => {
  const memory = await memoryProbe({ command: async cmd => (cmd === 'sysctl' ? String(18 * GiB) : 'page size of 16384 bytes\nPages free: 3457.\nPages inactive: 201505.\nPages speculative: 1781.') }, false, 'darwin');
  assert.equal(memory.totalBytes, 18 * GiB);
  assert.equal(memory.availableBytes, 16384 * (3457 + 201505 + 1781));
});

test('a malformed host sample cannot authorize disk use across stores', () => {
  const disk = { totalBytes: 10, usedBytes: 9, availableBytes: 9 };
  assert.throws(() => snapshotMetric({ timestamp: 1, disk }, 'disk', 2));
  assert.throws(() => snapshotMetric({ timestamp: '1', disk: { ...disk, usedBytes: 1 } }, 'disk', 2));
  assert.throws(() => snapshotMetric({ timestamp: 1, disk: { ...disk, usedBytes: 0.5 } }, 'disk', 2));
});

test('hive-manager publishes a complete native host snapshot or refuses a container', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'host metrics '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'host-metrics.json');
  const run = promisify(execFile);
  const command = run('bash', ['src/hive-manager/cli.sh', 'host-metrics', file, '--once'], { timeout: 15000, env: { ...process.env, HIVE_MANAGER_PACKAGE_VERSION: '', HOME: dir } });
  if (inContainer) {
    await assert.rejects(command, /outside Docker/);
    assert.deepEqual(await readdir(dir), []);
    return;
  }
  await command;
  const sample = JSON.parse(await readFile(file, 'utf8'));
  for (const key of ['memory', 'cpu', 'disk']) assert.ok(snapshotMetric(sample, key));
  assert.deepEqual(await readdir(dir), ['host-metrics.json']);
});
