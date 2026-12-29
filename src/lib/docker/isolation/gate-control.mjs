import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildDockerStartGatePath } from './start-gate.mjs';

const exec = promisify(execFile);
const docker = async args => (await exec('docker', args, { timeout: 3000, maxBuffer: 65536 })).stdout.trim();
const failure = (message, code) => Object.assign(new Error(message), { code });

// The daemon may run on another host. Neither local files nor a reusable
// container name prove ownership. Only print the nonce match, never Config.Env.
export function dockerLaunchGate({ sessionId, token, run = docker, delay = sleep, now = () => performance.now() }) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error('Invalid launch identity');
  const path = buildDockerStartGatePath(sessionId) + '.' + token;
  const format = '{{.Id}} {{.State.Status}} {{range .Config.Env}}{{if eq . "HIVE_SETUP_ID=' + token + '"}}owned{{end}}{{end}}';
  let id;
  async function ready({ launchResult, signal, mark }) {
    const until = now() + 150000;
    let interval = 100;
    do {
      signal?.throwIfAborted();
      const state = await run(['inspect', '--type', 'container', '--format', format, id || sessionId]).catch(() => null);
      if (state) {
        const match = /^([a-f0-9]{64}) (\w+) owned$/.exec(state);
        if (!match || (id && id !== match[1])) throw failure('Docker startup container identity changed', 'ESTALE');
        if (!id) {
          id = match[1];
          mark('container-observed');
        }
        if (['exited', 'dead', 'removing'].includes(match[2])) throw new Error('Startup wrapper exited');
        if (
          match[2] === 'running' &&
          (await run(['exec', id, 'test', '-f', path + '.ready']).then(
            () => true,
            () => false
          ))
        )
          return id;
      }
      const result = launchResult();
      if (result && !result.success) throw failure('Detached launcher failed before readiness', 'EIO');
      await delay(interval);
      interval = Math.min(1000, interval * 2);
    } while (now() < until);
    throw failure('Timed out verifying Docker readiness', 'ETIMEDOUT');
  }
  // Only the first link can authorize execution. Read receipt even if the
  // response was lost. Docker cp works after a short-lived command exits.
  async function release({ signal, stopPending, mark }) {
    if (!id || signal?.aborted || stopPending?.()) return false;
    await run(['exec', id, 'ln', path + '.ready', path]).catch(() => null);
    mark('release');
    for (let attempt = 0; attempt < 4; attempt++) {
      if (
        await run(['cp', id + ':' + path + '.accepted', '-']).then(
          () => true,
          () => false
        )
      ) {
        mark('gate-accepted');
        return true;
      }
      if (attempt < 3) await delay(200 * (attempt + 1));
    }
    return null;
  }
  return {
    ready,
    release,
    get id() {
      return id;
    },
  };
}
