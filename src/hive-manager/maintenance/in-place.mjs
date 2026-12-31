import { serveController } from './controller-server.mjs';
import { isDeepStrictEqual } from 'node:util';
import { helperPins } from './controller-components.mjs';
import { connect } from 'node:net';
import { chmod, mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { withStateLock } from '../../lib/runtime/state-lock.mjs';
import { resolveBotStateDir } from '../../lib/sessions/store.mjs';
import { createController, matchesVersion } from './controller.mjs';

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
  const requested = helperPins(args[1]);
  const client = connect(socket);
  // Losing the reply does not cancel staging. Never replay a mutation.
  const uncertain = 'Controller response unconfirmed. Check hive-manager in-place status before retrying.';
  client.setTimeout(['status', 'plan'].includes(action) ? 120000 : 1200000, () => client.destroy(new Error(uncertain)));
  let response;
  try {
    await once(client, 'connect');
    client.setEncoding('utf8');
    client.write([action, ...args].join(' ') + '\n');
    let output = '';
    for await (const chunk of client) {
      output += chunk;
      if (output.length > 1024 * 1024) throw new Error(uncertain);
    }
    response = JSON.parse(output);
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    throw new Error(uncertain, { cause: error });
  } finally {
    client.destroy();
  }
  if (typeof response?.failed !== 'string') {
    if (!Number.isSafeInteger(response?.supervisor) || response.supervisor <= 0 || !response.phase || typeof response.healthy !== 'boolean') throw new Error(uncertain);
    if (['apply', 'rollback', 'verify'].includes(action)) {
      if (!response.healthy || !Number.isSafeInteger(response.controller) || response.controller <= 0 || typeof response.selected !== 'string' || !response.selected || !matchesVersion(response.running?.version, response.selected)) throw new Error(uncertain);
      if (action === 'apply' && (response.selected !== args[0] || !isDeepStrictEqual(response.helpers, requested))) throw new Error(uncertain);
      if (action !== 'verify' && response.phase !== 'idle') throw new Error(uncertain);
    }
    if (action === 'plan' && (response.desired !== args[0] || !isDeepStrictEqual(response.desiredHelpers, requested))) throw new Error(uncertain);
  }
  console.log(JSON.stringify(response, null, 2));
  if (typeof response.failed === 'string' || response.phase === 'offline') process.exitCode = 1;
}
main().catch(e => {
  console.error(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? 'Supervisor unavailable. Drain this instance before migrating to supervised startup.' : e.message);
  process.exitCode = 1;
});
