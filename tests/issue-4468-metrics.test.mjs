/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { credentials } from './helpers/issue-4468-certificates.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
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

test('same device can have distinct restrictive byte and inode quotas', async () => {
  const { volumes } = await filesystems({ image: '/a', logs: '/b' }, async path => [{ dev: 1 }, { blocks: 50, bfree: 40, bavail: path === '/a' ? 1 : 20, bsize: 4096, files: 100, ffree: path === '/a' ? 100 : 0 }]);
  assert.equal(volumes.length, 1);
  assert.equal(volumes[0].availableBytes, 4096);
  assert.equal(volumes[0].freeFiles, 0);
});
