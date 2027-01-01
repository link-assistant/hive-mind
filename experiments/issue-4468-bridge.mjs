// Run on the Linux Docker host with the mount gate's disposable root.
// Both the root and an untrusted sibling get the same disposable client key.
// Only the root's source address is authorized. No metrics directory is mounted.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { metricsServer, privateAddress, validateSample } from '../src/host-metrics/network.mjs';
import { sample } from '../src/host-metrics/sample.mjs';
import { credentials } from '../tests/helpers/issue-4468-certificates.mjs';

const run = promisify(execFile);
const client = `
  umask 077
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT
  tar -xf - -C "$dir"
  HIVE_MIND_METRICS_CLIENT="$dir" "$1" host-metrics "$2"
`;

async function probe({ command, manager = 'hive-manager' }, bundle, action = 'probe') {
  const [bin, ...args] = command;
  const result = run(bin, [...args, '-ec', client, 'probe', manager, action], { signal: globalThis.AbortSignal.timeout(20000) });
  result.child.stdin.end(bundle);
  return JSON.parse((await result).stdout);
}

async function checkHost(value, host) {
  validateSample(value, host);
  assert.equal(value.memory.totalBytes, totalmem());
  const volume = value.volumes.find(row => row.roles.includes('system'));
  assert.equal(volume.id, String((await stat('/')).dev));
  const { blocks, bsize } = await statfs('/');
  assert.equal(volume.totalBytes, blocks * bsize);
}

export async function verify({ address, peer, root, sibling }) {
  const dir = await mkdtemp(join(tmpdir(), 'host-bridge-'));
  const host = randomUUID();
  let server;
  try {
    const { config } = await credentials(dir, address);
    async function start(port) {
      const initial = await sample({ host }, 1);
      server = metricsServer({ ...config, host, address, peer }, (options, sequence, previous) => (sequence === 1 ? initial : sample(options, sequence, previous)));
      server.listen(port, address);
      await once(server, 'listening');
      return server.address().port;
    }
    const port = await start(0);
    async function archive(identity) {
      await writeFile(join(dir, 'client.json'), JSON.stringify({ host: identity, port, address }));
      const args = ['-cf', '-', 'client.json', 'ca.crt', 'client.crt', 'client.key', 'server.crt'];
      return (await run('tar', args, { cwd: dir, encoding: 'buffer' })).stdout;
    }
    const bundle = await archive(host);
    const current = await probe(root, bundle);
    await checkHost(current, host);
    if (sibling) {
      let denied = false;
      server.prependListener('connection', socket => {
        if (privateAddress(socket.remoteAddress) && socket.remoteAddress !== peer) denied = true;
      });
      await assert.rejects(probe(sibling, bundle), /Host metrics unavailable/);
      assert.ok(denied, 'The sibling must reach the listener from a different address');
    }
    await assert.rejects(probe(root, await archive('wrong-host')), /Wrong host, stale or invalid metrics/);
    // Keep the issuing CA valid while substituting an obsolete server pin.
    await copyFile(join(dir, 'client.crt'), join(dir, 'server.crt'));
    await assert.rejects(probe(root, await archive(host)), /Metrics unavailable or untrusted/);
    await server[Symbol.asyncDispose]();
    await assert.rejects(probe(root, bundle), /ECONNREFUSED/);
    await start(port);
    const history = await probe(root, bundle, 'diagnostics');
    assert.equal(history[0].sequence, 1);
    assert.ok(history[0].timestamp > current.timestamp);
    await checkHost(history.at(-1), host);
  } finally {
    await server?.[Symbol.asyncDispose]();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const id = process.argv[2];
  assert.match(id, /^[a-f0-9]{64}$/);
  const inspect = async format => (await run('docker', ['inspect', '--format', format, id])).stdout.trim();
  const { Gateway: address, IPAddress: peer } = JSON.parse(await inspect('{{json .NetworkSettings.Networks.bridge}}'));
  assert.ok(address !== peer && [address, peer].every(ip => privateAddress(ip) && !ip.startsWith('127.')));
  const image = await inspect('{{.Image}}');
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const root = ['docker', 'exec', '-i', '--user', 'box', id, 'bash'];
  const sibling = ['docker', 'run', '-i', '--rm', '--pull', 'never', '--network', 'bridge', '--user', 'box', '--entrypoint', 'bash', image];
  await verify({ address, peer, root: { command: root }, sibling: { command: sibling } });
  console.log('Host metrics bridge passed including independent RAM and disk, peer denial, wrong host, stale pin, outage and reconnect');
}
