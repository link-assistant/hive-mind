// Run the installed start-command reconciler in a child process so its
// synchronous Docker probes cannot stall polling. A bot-only restart leaves
// the detached docker logs process alive, unlike a machine reboot.
import { readdir, realpath, readFile, readlink } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const pipe = /^pipe:\[\d+\]$/;

export async function activeFollowers(root = '/proc') {
  const matches = new Map();
  const captures = new Map();
  const procs = await readdir(root).catch(error => {
    if (error.code === 'ENOENT' && process.platform !== 'linux') return [];
    throw error;
  });
  for (const pid of procs.filter(name => /^\d+$/.test(name))) {
    const dir = join(root, pid);
    try {
      const comm = (await readFile(join(dir, 'comm'), 'utf8')).trim();
      if (!['docker', 'node', 'bun', 'nodejs'].includes(comm)) continue;
      const args = (await readFile(join(dir, 'cmdline'), 'utf8')).split('\0');
      if (args.at(-1) === '') args.pop();
      if (comm === 'docker' && args[1] === 'logs' && ['-f', '--follow'].includes(args[2])) {
        const name = args.at(-1);
        const output = await readlink(join(dir, 'fd', '1'));
        const since = args.indexOf('--since');
        const followers = matches.get(name) || [];
        followers.push({ output, since: since < 0 ? null : args[since + 1], timestamps: args.includes('--timestamps') });
        matches.set(name, followers);
      } else if (args.length === 5 && args[1].endsWith('/start-command/src/lib/detached-output.js')) {
        const input = await readlink(join(dir, 'fd', '0'));
        if (pipe.test(input)) captures.set(input, captures.has(input) ? null : { logPath: args[2], number: args[3], since: args[4] });
      }
    } catch (error) {
      // Processes vanish during the scan. Unrelated users' descriptors
      // may also be inaccessible. Neither provides positive evidence.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  for (const followers of matches.values()) for (const follower of followers) follower.capture = captures.get(follower.output);
  return matches;
}

export function isFollowed(record, followers) {
  if (record.options?.isolated !== 'docker' || !record.logPath) return false;
  const candidates = followers.get(record.options.sessionName);
  if (!Array.isArray(candidates)) return false;
  return candidates.some(({ output, capture, since, timestamps }) => {
    const attempt = record.attempt;
    if (!attempt?.number) return !since && !timestamps && output === record.logPath;
    return timestamps && !!since && since === attempt.startedAt && capture?.since === since && capture.number === String(attempt.number) && capture.logPath === record.logPath;
  });
}

// Let the launcher probe every record, including paused and exited tasks.
// Suppress only the redundant watcher spawn after a positive live probe.
export function reconcileWatchers(store, followers, resumeAllExecutions, startWatcher) {
  const records = store.getExecuting();
  const byUuid = new Map(records.map(record => [record.uuid, record]));
  if (byUuid.size !== records.length || records.some(record => typeof record.uuid !== 'string' || !record.uuid.trim())) throw new Error('Invalid launcher execution inventory');
  const outcomes = new Map();
  const result = resumeAllExecutions(
    { getExecuting: () => records, save: record => store.save(record) },
    {
      outputFormat: 'json',
      startWatcher(name, policy, logPath, uuid, options) {
        const record = byUuid.get(uuid);
        if (!record || record.options?.sessionName !== name || (record.logPath || null) !== logPath) throw new Error('Inconsistent watcher identity');
        if (followers === null) return startWatcher(name, policy, logPath, uuid, { ...options, hiveManaged: true });
        if (isFollowed(record, followers)) {
          outcomes.set(uuid, { action: 'running', message: 'Existing log follower retained' });
          return true;
        }
        const started = startWatcher(name, policy, logPath, uuid, { ...options, hiveManaged: true });
        if (started !== true) outcomes.set(uuid, { action: 'unknown', message: 'Completion watcher start unconfirmed' });
        return started;
      },
    }
  );
  if (!result.success) throw new Error('Execution reconciliation unavailable');
  const summary = JSON.parse(result.output);
  for (const item of summary.executions) if (item.action === 'reattached' && outcomes.has(item.uuid)) Object.assign(item, outcomes.get(item.uuid));
  return summary;
}

export async function reconcileInstalled(pkg, store, resumeAllExecutions, startWatcher, scan = activeFollowers) {
  if (pkg.name !== 'start-command') throw new Error('Unexpected launcher package');
  // start#314 serializes watcher creation and verifies the shell marker for
  // this execution, attempt, container and log. A log reader alone cannot.
  const followers = ['1.2.2', '1.2.3', '1.2.4', '1.2.5', '1.3.0'].includes(pkg.version) ? null : await scan();
  return reconcileWatchers(store, followers, resumeAllExecutions, startWatcher);
}

async function reconcile(binary) {
  const file = await realpath(binary);
  const dir = join(dirname(file), '..', 'lib');
  if (['true', '1'].includes(process.env.START_DISABLE_TRACKING) || basename(file) !== 'cli.js' || basename(join(dir, '..', '..')) !== 'start-command') {
    process.exitCode = 78; // Use the regular CLI for other launcher layouts.
    return;
  }
  // Older CLIs may not expose the JavaScript resume-all API. Fall back
  // only before the first probe or write, never after an ambiguous effect.
  if (!(await readdir(dir)).includes('execution-resume-all.js')) {
    process.exitCode = 78;
    return;
  }
  const pkg = JSON.parse(await readFile(join(dir, '..', '..', 'package.json'), 'utf8'));
  const { ExecutionStore } = await import(pathToFileURL(join(dir, 'execution-store.js')));
  const { resumeAllExecutions } = await import(pathToFileURL(join(dir, 'execution-resume-all.js')));
  const { startDetachedDockerCompletionWatcher } = await import(pathToFileURL(join(dir, 'docker-cleanup.js')));
  const store = new ExecutionStore({ appFolder: process.env.START_APP_FOLDER });
  console.log(JSON.stringify(await reconcileInstalled(pkg, store, resumeAllExecutions, startDetachedDockerCompletionWatcher)));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await reconcile(process.argv[2]);
