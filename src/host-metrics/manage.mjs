import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBoundedFile } from '../hive-manager/lib/files.mjs';
import { inContainer } from '../lib/resources/resource-probes.mjs';
import { metricsServer, requestMetrics, settings } from './network.mjs';

const run = promisify(execFile);
const name = 'org.hivemind.metrics';
const mac = process.platform === 'darwin';
const domain = 'gui/' + process.getuid?.();
const directory = join(homedir(), '.config', 'hive-mind-metrics');
const unit = mac ? join(homedir(), 'Library', 'LaunchAgents', name + '.plist') : join(homedir(), '.config', 'systemd', 'user', name + '.service');

export function definition(args, apple) {
  if (args.some(arg => !/^\/[\w./+@ -]+$/.test(arg))) throw new Error('Unsupported installation path');
  args = [...args, 'serve'];
  if (apple)
    return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map(value => '<string>' + value + '</string>').join('')}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer></dict></plist>\n`;
  return `[Unit]
Description=Hive Mind host measurements
[Service]
ExecStart=${args.map(arg => '"' + arg + '"').join(' ')}
NoNewPrivileges=yes
Restart=on-failure
RestartSec=30
UMask=0077
[Install]
WantedBy=default.target
`;
}

async function control(verb) {
  const args = mac ? { start: ['bootstrap', domain, unit], stop: ['bootout', domain + '/' + name], status: ['print', domain + '/' + name] }[verb] : ['--user', ...{ start: ['enable', '--now'], stop: ['disable', '--now'], status: ['is-active'] }[verb], name + '.service'];
  try {
    await run(mac ? '/bin/launchctl' : 'systemctl', args, { timeout: 10000 });
    return true;
  } catch (error) {
    if (verb === 'status' && (mac ? [3, 113].includes(error.code) : [3, 4].includes(error.code))) return false;
    throw new Error('User service manager unavailable or ' + verb + ' failed. Check the user login session.', { cause: error });
  }
}

async function replace(contents, path = unit) {
  const temporary = path + '.' + randomUUID();
  await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
  if (!mac && path === unit) await run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 });
}

export const commands = ['install', 'upgrade', 'rollback', 'start', 'restart', 'status', 'stop', 'remove', 'probe', 'diagnostics', 'serve'];
export async function manage(action) {
  if (['probe', 'diagnostics'].includes(action)) {
    const client = await settings(process.env.HIVE_MIND_METRICS_CLIENT || directory, 'client');
    console.log(JSON.stringify(await requestMetrics(client, action === 'diagnostics')));
    return;
  }
  if (inContainer || !['darwin', 'linux'].includes(process.platform) || !process.getuid()) throw new Error('Install host-metrics as an unprivileged host user on Linux or macOS');
  if (action === 'serve') {
    const config = await settings(directory, 'server');
    metricsServer(config).listen(config.port, config.address);
    return;
  }
  const active = await control('status');
  if (action === 'status') {
    console.log(active ? 'active' : 'inactive');
    return;
  }
  if (['stop', 'remove'].includes(action)) {
    // Disable an inactive enabled unit too, but make repeated removals safe.
    const installed =
      !mac &&
      (await lstat(unit).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      }));
    if (active || installed) await control('stop');
    if (action === 'remove') {
      await rm(unit, { force: true });
      await rm(unit + '.previous', { force: true });
      if (!mac) await run('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 });
    }
    return;
  }
  await settings(directory, 'server');
  if (['install', 'upgrade', 'rollback'].includes(action)) {
    await mkdir(dirname(unit), { recursive: true, mode: 0o700 });
    const read = file => readBoundedFile(file, 16384, 'service definition', { noFollow: true });
    const next = action === 'rollback' ? await read(unit + '.previous') : Buffer.from(definition([process.execPath, fileURLToPath(new URL('../host-metrics.mjs', import.meta.url))], mac));
    const current = await read(unit).catch(async error => {
      await lstat(unit).then(
        () => {
          throw error;
        },
        e => {
          if (e.code !== 'ENOENT') throw e;
        }
      );
    });
    if (current?.equals(next)) {
      if (action !== 'upgrade' || !active) return;
    } else {
      if (current && action !== 'rollback') await replace(current, unit + '.previous');
      await replace(next);
      if (!active) return;
    }
  }
  if (active && action !== 'start') await control('stop');
  if (!active || action !== 'start') await control('start');
}
