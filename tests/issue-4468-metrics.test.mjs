/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { credentials } from './helpers/issue-4468-certificates.mjs';
import { registerHooks } from 'node:module';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metricsServer, privateAddress, requestMetrics, validateSample } from '../src/host-metrics/network.mjs';
import { definition } from '../src/host-metrics/manage.mjs';
import { filesystems, gpuCounters, sample } from '../src/host-metrics/sample.mjs';

test('native counters identify capability gaps and independent filesystems', async () => {
  const value = await sample({ host: 'example' }, 1);
  assert.ok(value.cpu.cpuCount > 0 && value.memory.totalBytes > 0 && value.disk.totalBytes > 0);
  assert.ok(value.gaps.includes('gpu'));
  assert.equal(gpuCounters('0, 0, 4096, 0\n1, 65, 8192, 400').length, 2);
  const { volumes, gaps } = await filesystems({ logs: '/a', image: '/a', db: '/b', missing: '/' }, async path => {
    if (path === '/') throw new Error();
    return [{ dev: path }, { blocks: 50, bfree: 10, bavail: 8, bsize: 512, files: 5, ffree: 0 }];
  });
  assert.equal(volumes.length, 2);
  assert.deepEqual(volumes[0].roles, ['logs', 'image']);
  assert.equal(volumes[0].freeFiles, 0);
  assert.deepEqual(gaps, ['missing']);
});

test('deny public and wildcard binds, stale data and unsafe service paths', () => {
  for (const address of ['0.0.0.0', '::', '172.32.0.1', '203.0.113.5']) assert.equal(privateAddress(address), false);
  assert.throws(() => definition(['/tmp/$x'], false));
  for (const apple of [true, false]) assert.match(definition(['/bin/node', '/Home/Some User/host-metrics.mjs'], apple), /serve/);
  assert.throws(() => validateSample({ host: 'a', version: 1, scope: 'host', sequence: 1, volumes: [], timestamp: 1 }, 'a', 16000));
});

test('mutual TLS, pinned identity, bounded history and reconnect', { timeout: 30000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'metrics-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { client, config } = await credentials(cwd);
  const server = metricsServer(config, async ({ host }, sequence) => ({ host, sequence, version: 1, scope: 'host', volumes: [], gaps: ['disk'], timestamp: Date.now() }));
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  client.port = server.address().port;
  await assert.rejects(requestMetrics({ ...client, host: 'other' }));
  await assert.rejects(requestMetrics({ ...client, tls: { ca: client.tls.ca } }));
  await assert.rejects(requestMetrics({ ...client, fingerprint: 'old' }));
  assert.equal((await requestMetrics(client, true))[0].host, 'expected');
  assert.equal((await requestMetrics(client)).sequence, 1);
});

test('Darwin handles disabled swap, addressless interfaces, counters and missing columns', async () => {
  const { swap, interfaces, transfers } = await import('../src/host-metrics/darwin.mjs');
  assert.deepEqual(swap('total = 0.00M used = 0.00M free = 0.00M'), { totalBytes: 0, availableBytes: 0 });
  assert.equal(swap('total = 1G free = 100.25M').availableBytes, 100.25 * 2 ** 20);
  assert.throws(() => swap('total = 0.00M'));
  const header = 'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll Drop';
  const data = 'en0 1500 <Link#4> 123 4 101 98 5 102 0 3';
  assert.deepEqual(interfaces([header, data, data.replace('<Link#4>', 'local')].join('\n')), [{ device: 'en0', rxBytes: 101, txBytes: 102, errors: 9, drops: 3 }]);
  assert.throws(() => interfaces(header.replace('Drop', 'Other') + '\n' + data));
  assert.deepEqual(transfers('disk0 disk1\nKB/t xfrs MB KB/t xfrs MB\n12.00 123 1.50 0 0 0'), [
    { device: 'disk0', transferBytes: 1.5 * 2 ** 20 },
    { device: 'disk1', transferBytes: 0 },
  ]);
  assert.throws(() => transfers('disk0\nKB/t tps MB/s\n12.00 123 1.50'));
});

test('reject conflicting host scopes, future counters, malformed capacity and duplicate devices', async () => {
  const input = await sample({ host: 'node' }, 1);
  assert.equal(validateSample(input, 'node'), input);
  const disk = input.volumes[0];
  for (const change of [{ timestamp: Date.now() + 60000 }, { volumes: [disk, disk] }, { volumes: [{ ...disk, roles: ['untrusted\nlabel'] }] }, { volumes: [{ ...disk, availableBytes: disk.totalBytes + 1 }] }, { memory: { ...input.memory, usedBytes: -1 } }, { memoryPressure: 101 }, { gaps: 'unavailable' }]) assert.throws(() => validateSample({ ...input, ...change }, 'node'));
});

test('a disk summary must identify the measured limiting device and its own counters', () => {
  const disk = { id: 'a', roles: ['system'], totalBytes: 100, availableBytes: 1, usedBytes: 99 };
  const other = { ...disk, id: 'b', roles: ['logs'], availableBytes: 50, usedBytes: 50 };
  const value = { version: 1, scope: 'host', host: 'h', timestamp: Date.now(), sequence: 1, volumes: [disk, other], disk, gaps: [] };
  assert.equal(validateSample(value, 'h'), value);
  for (const change of [{ volumes: [] }, { disk: { ...disk, id: 'b' } }, { disk: { ...disk, totalBytes: 101 } }, { disk: { ...disk, usedBytes: 98 } }, { disk: other }, { memory: 0 }]) {
    assert.throws(() => validateSample({ ...value, ...change }, 'h'), /host disk summary|host RAM/);
  }
});

test('reject ambiguous GPU identities and unsafe byte counters', () => {
  for (const raw of ['-1,0,1,0', '1.2,0,1,0', '0,0,1,0\n0,60,2,1', '0,0,9000000000,0']) assert.throws(() => gpuCounters(raw), /GPU/);
});

test('same device can have distinct restrictive byte and inode quotas', async () => {
  const { volumes } = await filesystems({ image: '/a', logs: '/b' }, async path => [{ dev: 1 }, { blocks: 50, bfree: 40, bavail: path === '/a' ? 1 : 20, bsize: 4096, files: 100, ffree: path === '/a' ? 100 : 0 }]);
  assert.equal(volumes.length, 1);
  assert.equal(volumes[0].availableBytes, 4096);
  assert.equal(volumes[0].freeFiles, 0);
});

// Only the isolated import below sees these bindings. Never talk to the
// runner's service manager or write a unit into the runner's home.
export const inContainer = false;
export let homedir, execFile;
test('host service installation, restart, upgrade and rollback preserve the last version and refuse unsafe files', { timeout: 30000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'service-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.config', 'hive-mind-metrics');
  const mac = process.platform === 'darwin';
  const unit = mac ? join(home, 'Library', 'LaunchAgents', 'org.hivemind.metrics.plist') : join(home, '.config', 'systemd', 'user', 'org.hivemind.metrics.service');
  const start = mac ? 'bootstrap' : 'enable';
  const stop = mac ? 'bootout' : 'disable';
  const calls = [];
  let active = false;
  let broken = true;
  homedir = () => home;
  execFile = (command, args, options, done) => {
    assert.equal(command, mac ? '/bin/launchctl' : 'systemctl');
    if (!mac) assert.equal(args[0], '--user');
    const action = args[mac ? 0 : 1];
    const status = mac ? 'print' : 'is-active';
    if (mac) {
      const domain = 'gui/' + process.getuid();
      assert.ok([status, start, stop].includes(action));
      assert.deepEqual(args.slice(1), action === start ? [domain, unit] : [domain + '/org.hivemind.metrics']);
    } else {
      assert.ok([status, start, stop, 'daemon-reload'].includes(action));
      const service = 'org.hivemind.metrics.service';
      assert.deepEqual(args.slice(2), action === 'daemon-reload' ? [] : action === status ? [service] : ['--now', service]);
    }
    assert.equal(options.timeout, 10000);
    calls.push(action);
    if (broken || (action === status && !active)) return done(Object.assign(new Error('service status'), { code: broken ? 1 : mac ? 113 : 3 }));
    if (action === start || action === stop) active = action === start;
    done(null, '');
  };
  const mocks = new Set(['node:os', 'node:child_process', '../lib/resources/resource-probes.mjs']);
  const target = new URL('../src/host-metrics/manage.mjs?fixture', import.meta.url).href;
  const intercepted = new Set();
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (context.parentURL === target && mocks.has(id)) {
        intercepted.add(id);
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(id, context);
    },
  });
  t.after(() => hooks.deregister());
  const { manage } = await import(target);
  assert.deepEqual(intercepted, mocks);
  if (!process.getuid?.() || (!mac && process.platform !== 'linux')) {
    await assert.rejects(manage('install'), /unprivileged host user/);
    assert.deepEqual(calls, []);
    return;
  }
  await mkdir(config, { recursive: true, mode: 0o700 });
  await credentials(config);
  await assert.rejects(manage('status'), /manager unavailable/);
  broken = false;
  await manage('install');
  assert.equal(active, false);
  const installed = await readFile(unit, 'utf8');
  const info = await stat(unit);
  assert.equal(info.mode & 0o777, 0o600);
  await manage('install');
  assert.equal((await stat(unit)).ino, info.ino);
  await manage('start');
  await manage('start');
  assert.equal(calls.filter(action => action === start).length, 1);
  await manage('restart');
  assert.deepEqual(calls.slice(-2), [stop, start]);
  await chmod(join(config, 'server.key'), 0o644);
  await assert.rejects(manage('upgrade'), /private/);
  assert.equal(active, true);
  await chmod(join(config, 'server.key'), 0o600);
  const previous = installed.replace('host-metrics.mjs', 'previous/host-metrics.mjs');
  assert.notEqual(previous, installed);
  await writeFile(unit, previous);
  await manage('upgrade');
  assert.equal(await readFile(unit, 'utf8'), installed);
  await manage('upgrade');
  assert.equal(await readFile(unit + '.previous', 'utf8'), previous);
  await manage('rollback');
  assert.deepEqual(calls.slice(-2), [stop, start]);
  assert.equal(await readFile(unit, 'utf8'), previous);
  assert.equal(active, true);
  await manage('stop');
  assert.equal(active, false);
  await manage('remove');
  await manage('remove');
  await assert.rejects(stat(unit), { code: 'ENOENT' });
  await assert.rejects(stat(unit + '.previous'), { code: 'ENOENT' });
  await symlink(join(config, 'server.json'), unit);
  await assert.rejects(manage('install'), /Could not read service definition/);
  assert.equal(active, false);
});
