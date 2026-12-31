/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metricsServer, privateAddress, requestMetrics, settings, validateSample } from '../src/host-metrics/network.mjs';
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
  const openssl = (...args) => promisify(execFile)('openssl', args, { cwd });
  await writeFile(join(cwd, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  await openssl('req', '-config', 'ca.cnf', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=test-ca', '-days', '1', '-sha256');
  await writeFile(join(cwd, 'san'), 'authorityKeyIdentifier=keyid:always\nsubjectKeyIdentifier=hash\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nsubjectAltName=IP:127.0.0.1\n');
  for (const role of ['server', 'client']) {
    await writeFile(join(cwd, role + '.json'), JSON.stringify({ host: 'expected' }));
    await openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', role + '.key', '-out', role + '.csr', '-subj', '/CN=' + role);
    await chmod(join(cwd, role + '.key'), 0o600);
    await openssl('x509', '-req', '-in', role + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', role + '.crt', '-days', '1', '-extfile', 'san', '-sha256');
    await openssl('verify', '-CAfile', 'ca.crt', role + '.crt');
  }
  const client = await settings(cwd, 'client');
  const config = await settings(cwd, 'server');
  const server = metricsServer(config, async ({ host }, sequence) => ({ host, sequence, version: 1, scope: 'host', volumes: [], timestamp: Date.now() }));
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
