import { infrastructureCause } from '../../../recovery/oom.mjs';
// Host-wide evidence is sampled once per controller, never per Docker poll.
// Journal access is optional (normally unavailable inside the bot container).
import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isCompletionHandled } from '../completion-state.mjs';

const exec = promisify(execFile);
const normalized = id => id?.replaceAll('-', '').toLowerCase();
const boot = { bootTime: Date.now() - uptime() * 1000 };
const loaded = readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(
  value => {
    boot.bootId = normalized(value.trim());
  },
  () => {
    /* Non-Linux controllers use uptime. */
  }
);

export function heartbeat(info, now = Date.now()) {
  if ((process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith('unix:')) || process.env.DOCKER_CONTEXT || info.isolationBackend !== 'docker' || info.launchPending || info.stopPending || info.stopRequestedByUser || isCompletionHandled(info)) return false;
  if (!info.hostInterruption && info.hostHeartbeat?.bootId === boot.bootId && now - Date.parse(info.hostHeartbeat?.at) < 30000) return false;
  delete info.hostInterruption;
  info.hostHeartbeat = { bootId: boot.bootId, at: new Date(now).toISOString() };
  return true;
}

async function journalctl(args) {
  const { stdout } = await exec('journalctl', ['--no-pager', ...args], { timeout: 2000, maxBuffer: 128 * 1024 });
  return stdout;
}

async function previousBoot(journal, current, verbose) {
  try {
    const boots = JSON.parse(await journal(['--list-boots', '-o', 'json', '-n', '2']));
    const id = normalized(boots.find(row => Number(row.index) === -1)?.boot_id);
    if (!/^[a-f0-9]{32}$/.test(id) || normalized(boots.find(row => Number(row.index) === 0)?.boot_id) !== current.bootId) return null;
    const tail = await journal(['-b', id, '-n', '100', '-o', 'short-iso']);
    // An empty, inaccessible or truncated journal cannot prove a hard reset.
    if (!tail?.trim() || /-- No entries --|permission denied/i.test(tail)) return null;
    return { id, clean: /Journal stopped|systemd-shutdown/.test(tail) };
  } catch (error) {
    if (verbose) console.log('[VERBOSE] Previous host journal unavailable:', error.code || error.name);
    return null;
  }
}

// Restrict kernel evidence to full container IDs from a verified launch.
// Neither raw journal lines nor arbitrary process names leave the controller.
async function survivedVictims(previous, journal, verbose) {
  const victims = new Map();
  try {
    const lines = await journal(['-k', '-b', previous.id, '--grep=oom-kill:.*task_memcg=', '-o', 'short-unix', '-n', '100']);
    for (const line of lines.split('\n')) {
      const match = /^(\d+\.\d+) .*?oom-kill:.*?task_memcg=[^,]*[/-]([a-f0-9]{64})(?:\.scope)?,task=([\w.-]{1,15}),pid=/.exec(line);
      if (!match) continue;
      const [, seconds, id, task] = match;
      victims.set(id, { time: Number(seconds) * 1000, task });
    }
  } catch (error) {
    if (verbose) console.log('[VERBOSE] Previous kernel evidence unavailable:', error.code || error.name);
  }
  return victims;
}

export async function correlateHostBoot(resumed, { hostBoot = boot, journal = journalctl, verbose }) {
  await loaded;
  const interrupted = resumed
    .map(row => row.sessionInfo)
    .filter(info => {
      if (info.isolationBackend !== 'docker' || info.stopPending || info.stopRequestedByUser || info.launchPending || isCompletionHandled(info) || info.retainedForResume || info.paused || info.pendingCompletion) return false;
      const sample = info.hostHeartbeat;
      if (!Number.isFinite(Date.parse(sample?.at))) return false;
      return sample.bootId && hostBoot.bootId ? normalized(sample.bootId) !== hostBoot.bootId : Date.parse(sample.at) < hostBoot.bootTime - 1000;
    });
  if (!interrupted.length) return;
  const previous = hostBoot.bootId && (await previousBoot(journal, hostBoot, verbose));
  const victims = previous && interrupted.some(info => info.launchGate?.id) ? await survivedVictims(previous, journal, verbose) : null;
  for (const info of interrupted) {
    const victim = victims?.get(info.launchGate?.id);
    const reset = previous?.clean === false && normalized(info.hostHeartbeat.bootId) === previous.id;
    info.hostInterruption = { cause: reset ? 'host-reset' : 'host-reboot', count: interrupted.length, bootTime: hostBoot.bootTime };
    if (victim && previous.id === normalized(info.hostHeartbeat.bootId) && victim.time >= new Date(info.startTime).getTime() && victim.time < Date.parse(info.hostHeartbeat.at)) info.hostInterruption.survivedVictim = { task: victim.task, at: new Date(victim.time).toISOString() };
  }
  if (verbose) console.log('[VERBOSE] Host boot changed since the last running sample for', interrupted.length, 'Docker tasks.');
}

export function applyHostEvidence(info, status, exitCode) {
  const host = info.hostInterruption;
  const ended = Date.parse(status?.endTime || status?.finishedAt);
  const observed = { ...status, exitCode };
  if (host && (!Number.isFinite(ended) || ended >= host.bootTime - 1000)) observed.hostInterruption = host;
  if (!infrastructureCause(observed)) return status;
  return { ...observed, status: 'killed' };
}
