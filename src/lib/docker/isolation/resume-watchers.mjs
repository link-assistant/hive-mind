// Run the installed start-command reconciler in a child process so its
// synchronous Docker probes cannot stall polling. A bot-only restart leaves
// the detached docker logs process alive, unlike a machine reboot.
import { readdir, realpath, readFile, readlink } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function activeFollowers(root = '/proc') {
  const matches = new Map();
  const procs = await readdir(root).catch(() => []);
  for (const pid of procs.filter(name => /^\d+$/.test(name))) {
    const dir = join(root, pid);
    // eslint-disable-next-line no-await-in-loop -- keep /proc reads bounded at startup
    const comm = await readFile(join(dir, 'comm'), 'utf8').catch(() => null);
    if (comm?.trim() !== 'docker') continue;
    // eslint-disable-next-line no-await-in-loop -- verify individual process arguments
    const [cmd, output] = await Promise.all([readFile(join(dir, 'cmdline'), 'utf8'), readlink(join(dir, 'fd', '1'))]).catch(() => []);
    const args = cmd?.split('\0').filter(Boolean);
    if (args?.[1] === 'logs' && (args.includes('-f') || args.includes('--follow'))) matches.set(args.at(-1), output);
  }
  return matches;
}
export function isFollowed(record, followers) {
  const output = followers.get(record.options?.sessionName);
  return record.options?.isolated === 'docker' && !!output && (output === record.logPath || (!!record.attempt?.number && /^pipe:\[\d+\]$/.test(output)));
}

async function reconcile(binary) {
  const file = await realpath(binary);
  const dir = join(dirname(file), '..', 'lib');
  const followers = await activeFollowers();
  if (!followers.size || basename(file) !== 'cli.js' || basename(join(dir, '..', '..')) !== 'start-command') {
    process.exitCode = 78; // No shared follower. Use the regular CLI.
    return;
  }
  const { ExecutionStore } = await import(pathToFileURL(join(dir, 'execution-store.js')));
  const { resumeAllExecutions } = await import(pathToFileURL(join(dir, 'execution-resume-all.js')));
  const store = new ExecutionStore({ appFolder: process.env.START_APP_FOLDER });
  const executing = store.getExecuting();
  const retained = executing.filter(record => isFollowed(record, followers));
  const result = resumeAllExecutions({ getExecuting: () => executing.filter(record => !retained.includes(record)), save: record => store.save(record) }, { outputFormat: 'json' });
  if (!result.success) throw new Error('Execution reconciliation unavailable');
  const { executions } = JSON.parse(result.output);
  for (const task of retained) executions.push({ uuid: task.uuid, backend: 'docker', sessionName: task.options.sessionName, state: 'running', action: 'running', message: 'Existing log follower retained' });
  console.log(JSON.stringify({ count: executions.length, executions }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await reconcile(process.argv[2]);
