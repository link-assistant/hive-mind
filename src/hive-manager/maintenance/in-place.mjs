import { serveController } from './controller-server.mjs';
import { connect } from 'node:net';
import { chmod, mkdir } from 'node:fs/promises';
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
  const server = await serveController(controller, socket);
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
    console.log('hive-manager in-place supervise | status | plan VERSION [HELPER@VERSION,...] | apply VERSION [HELPER@VERSION,...] | verify | rollback');
    return;
  }
  if (action === 'supervise') {
    if (args.length) throw new Error('Configure the supervised bot via the deployment environment or mounted configuration.');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    return withStateLock('supervisor', supervise, { mode: 'pid', timeoutMs: 0, heartbeatMs: 30000 });
  }
  if (!['status', 'verify', 'plan', 'apply', 'rollback'].includes(action) || !(['plan', 'apply'].includes(action) ? [1, 2] : [0]).includes(args.length) || args.some(arg => /\s/.test(arg))) throw new Error('Expected status, verify, rollback, plan VERSION or apply VERSION');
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
