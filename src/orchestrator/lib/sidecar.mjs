import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { hostingEnvNames } from '../../lib/git-hosting/hosts.mjs';
import { taskCredentials } from '../../lib/git-hosting/transport.mjs';
import { getDockerIsolationImage } from '../../lib/cli/hive/mind-image.mjs';
import { resolveDockerIsolationMountSources } from '../../lib/docker/mount-namespace.mjs';
import { clientFor } from './client.mjs';

const present = path =>
  access(path).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
const docker = promisify(execFile);
const instance = process.env.HIVE_ORCHESTRATOR_INSTANCE || hostname();
const telegramOwner = 'io.github.link-assistant.hive-mind.telegram-sidecar';
const home = '/home/box';
const localPort = process.env.HIVE_ORCHESTRATOR_PORT || '8080';
const credentialPaths = ['.config/gh', '.config/git', '.gitconfig', '.claude', '.claude.json', '.codex', '.gemini', '.config/antigravity', '.qwen', '.local/share/link-assistant-agent', '.config/link-assistant-agent', '.local/share/opencode', '.config/opencode', '.agents'];

export async function sidecarPlan({ telegram, token, address, env = process.env, homeDir = homedir(), exists = present, resolveMounts = resolveDockerIsolationMountSources, container }) {
  const name = `hive-${telegram ? 'telegram' : 'orchestrator'}-${instance}`;
  const image = env.HIVE_ORCHESTRATOR_IMAGE || getDockerIsolationImage({ env });
  // DinD's host is the root container. With the host socket join that
  // container's network namespace instead. Neither case publishes a port.
  const network = (container ?? (await exists('/.dockerenv'))) && env.HIVE_MIND_IMAGE_VARIANT !== 'dind' ? `container:${hostname()}` : 'host';
  const args = ['run', '--detach', '--rm', '--init', '--name', name, '--user', 'box', '--network', network];
  const paths = telegram ? ['.config/gh', '.config/git', '.gitconfig'] : credentialPaths;
  const found = await Promise.all(paths.map(path => exists(join(homeDir, path))));
  const mounts = paths.filter((_, index) => found[index]).map(path => ({ source: join(homeDir, path), target: join(home, path) }));
  const childEnv = { ...env, ...(await taskCredentials('gitlab', env)), HIVE_ORCHESTRATOR_TOKEN: token };
  const pass = ['HIVE_ORCHESTRATOR_TOKEN', ...hostingEnvNames, 'GIT_CONFIG_GLOBAL'];
  let command;
  if (telegram) {
    args.push('--label', `${telegramOwner}=${instance}`);
    const state = join(homeDir, '.hive-mind', 'telegram-sidecar');
    mounts.push({ source: state, target: join(home, '.hive-mind') });
    if (env.HIVE_MIND_CONFIGURATION_FILE) {
      childEnv.HIVE_MIND_CONFIGURATION_FILE = join(home, 'telegram-manager.lino');
      mounts.push({ source: env.HIVE_MIND_CONFIGURATION_FILE, target: childEnv.HIVE_MIND_CONFIGURATION_FILE, readOnly: true });
      pass.push('HIVE_MIND_CONFIGURATION_FILE');
    }
    pass.push('HIVE_MIND_NETWORK_RETRY_BUDGET_MS', 'HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS', 'HIVE_MIND_NETWORK_DEBUG', 'HIVE_MIND_DEADLINE_AT_MS', ...Object.keys(env).filter(key => key.startsWith('TELEGRAM_')));
    command = ['hive-telegram-bot', '--use-orchestrator', address, '--isolation', 'screen'];
  } else {
    pass.push(...Object.keys(env).filter(key => /^(?:HIVE_MIND_|ANTHROPIC_|OPENAI_|GEMINI_|CLAUDE_|CODEX_)/.test(key) && !/^HIVE_MIND_(?:TELEGRAM|CONFIGURATION|STATE)/.test(key)));
    command = ['orchestrator', '--api-port', localPort, '--idle-seconds', env.HIVE_ORCHESTRATOR_IDLE_SECONDS || '60'];
  }
  for (const key of pass) if (childEnv[key]) args.push('--env', key);
  for (const mount of await resolveMounts({ mounts, image, env })) args.push('--mount', `type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ',readonly' : ''}`);
  args.push('--entrypoint', command[0], image, ...command.slice(1));
  return { name, args, env: childEnv };
}

async function startLocal(client, token) {
  const plan = await sidecarPlan({ telegram: false, token });
  console.log('[orchestrator] Starting local sidecar');
  try {
    await docker('docker', plan.args, { env: plan.env });
  } catch (error) {
    // Concurrent first submissions race on Docker's atomic container name.
    if (!error.stderr?.includes('already in use')) throw error;
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(500);
    if (await client.probe().catch(() => null)) return client;
  }
  throw new Error(`Orchestrator did not become ready. Check docker logs ${plan.name}`);
}

let starting;
export async function localClient(start) {
  const dir = join(homedir(), '.hive-mind');
  const path = join(dir, 'orchestrator.token');
  if (start) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path, randomUUID(), { flag: 'wx', mode: 0o600 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } else if (!(await present(path))) return null;
  const token = (await readFile(path, 'utf8')).trim();
  if (!token) throw new Error('Empty local orchestrator token');
  const client = clientFor(`127.0.0.1:${localPort}`, token);
  try {
    await client.probe();
    return client;
  } catch (error) {
    if (!start && error.cause?.code === 'ECONNREFUSED') return null;
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
  }
  starting ??= startLocal(client, token).finally(() => {
    starting = null;
  });
  return starting;
}

// A killed root can leave its old bot polling on a host socket. Docker stop
// can return before --rm releases the name. Never stop a replacement by name.
export async function launchTelegramSidecar(plan, listening, { run = docker, delay = sleep } = {}) {
  const owner = async () => {
    const { stdout } = await run('docker', ['ps', '--all', '--no-trunc', '--filter', `label=${telegramOwner}=${instance}`, '--format', '{{.ID}} {{.Names}} {{.State}}'], { timeout: 5000 });
    for (const line of stdout.trim().split('\n')) {
      const [id, name, state] = line.split(' ');
      if (name !== plan.name) continue;
      if (!/^[a-f0-9]{64}$/.test(id) || !state) throw new Error('Invalid Telegram sidecar identity');
      return { id, state };
    }
    return null;
  };
  if (!listening()) return null;
  const previous = await owner();
  if (previous && !['exited', 'dead', 'removing'].includes(previous.state) && listening()) {
    try {
      await run('docker', ['stop', previous.id], { timeout: 30000 });
    } catch (error) {
      if (error.stderr?.trim() !== `Error response from daemon: No such container: ${previous.id}`) throw error;
    }
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt) await delay(250);
    if (!listening()) return null;
    if (previous) {
      const current = await owner();
      if (current && current.id !== previous.id) throw new Error('Telegram sidecar owner changed during removal');
      if (current) continue;
    }
    if (!listening()) return null;
    try {
      const { stdout } = await run('docker', plan.args, { env: plan.env });
      const id = stdout.trim();
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Unconfirmed Telegram sidecar launch');
      return id;
    } catch (error) {
      // A late name conflict is proof of rejection only for the exact old
      // container. A lost reply or a competing owner must never be replayed.
      if (!previous || !error.stderr?.includes(`Conflict. The container name "/${plan.name}" is already in use by container "${previous.id}".`)) throw error;
    }
  }
  throw new Error(`Telegram sidecar removal unconfirmed for ${plan.name}`);
}

export async function startTelegram(service, token) {
  await mkdir(join(homedir(), '.hive-mind', 'telegram-sidecar'), { recursive: true, mode: 0o700 });
  const plan = await sidecarPlan({ telegram: true, token, address: service.address });
  const id = await launchTelegramSidecar(plan, () => service.server.listening);
  if (!id) return;
  console.log(`[orchestrator] Started Telegram sidecar ${plan.name}`);
  const stop = () => docker('docker', ['stop', id]).catch(error => console.error(error.message));
  if (!service.server.listening) return stop();
  service.server.once('close', stop);
  docker('docker', ['wait', id])
    .then(() => {
      if (service.server.listening) {
        console.error('[orchestrator] Telegram sidecar exited unexpectedly');
        process.exitCode = 1;
        service.close();
      }
    })
    .catch(error => {
      console.error(error.message);
      service.close();
    });
}
