import { createServer, connect } from 'node:net';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { withStateLock } from '../../lib/runtime/state-lock.mjs';
import { resolveBotStateDir } from '../../lib/sessions/store.mjs';
import { createController } from './controller.mjs';

const dir = join(resolveBotStateDir(), 'controller');
const socket = join(dir, 'control.sock');
const [action, ...args] = process.argv.slice(2);

async function supervise() {
  const controller = createController({ dir, base: resolve(import.meta.dirname, '../../..'), args });
  await rm(socket, { force: true });
  const server = createServer(client => {
    client.on('error', () => client.destroy());
    let input = '';
    client.setEncoding('utf8');
    client.on('data', chunk => {
      input += chunk;
      if (input.length > 256) return client.destroy();
      if (!input.includes('\n')) return;
      client.pause();
      const [verb, version] = input.trim().split(' ');
      void controller.operate(verb, version).then(
        data => client.end(JSON.stringify(data)),
        e => client.end(JSON.stringify({ failed: e.message, ...controller.status() }))
      );
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  const done = new Promise(resolveDone => {
    process.once('SIGTERM', resolveDone);
    process.once('SIGINT', resolveDone);
  });
  let watcher;
  try {
    await controller.boot();
    watcher = setInterval(() => void controller.watch(), 10000);
    await done;
  } finally {
    clearInterval(watcher);
    server.close();
    await controller.shutdown();
  }
}

async function main() {
  if (!action || action === '--help') {
    console.log('hive-manager in-place supervise | status | plan VERSION | apply VERSION | verify | rollback');
    return;
  }
  if (action === 'supervise') {
    if (args.length) throw new Error('Configure the supervised bot via the deployment environment or mounted configuration.');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    return withStateLock('supervisor', supervise, { mode: 'pid', timeoutMs: 0, heartbeatMs: 30000 });
  }
  const client = connect(socket);
  await once(client, 'connect');
  client.write([action, ...args].join(' ') + '\n');
  let output = '';
  for await (const chunk of client) output += chunk;
  const response = JSON.parse(output);
  console.log(JSON.stringify(response, null, 2));
  if (response.failed || response.phase === 'offline') process.exitCode = 1;
}
main().catch(e => {
  console.error(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? 'Supervisor unavailable. Drain this instance before migrating to supervised startup.' : e.message);
  process.exitCode = 1;
});
