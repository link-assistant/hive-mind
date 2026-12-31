import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const read = async args => (await run('docker', args, { timeout: 4000, maxBuffer: 1024 * 1024 })).stdout.trim();

// Include stopped containers and mounts owned by unrelated names. A bind
// source can have a different prefix on the daemon and the root client.
export async function forkUnused(sessionId, docker = read, owner) {
  try {
    const ids = (await docker(['ps', '--all', '--quiet', '--no-trunc'])).split('\n').filter(Boolean);
    if (ids.length > 2048 || ids.some(id => !/^[a-f0-9]{64}$/.test(id))) return false;
    const suffix = '/.hive-mind-sqlite-forks/' + sessionId;
    // A stopped owner may still have its own bind mounted during a retained
    // merge. No exception is allowed during removal.
    const format = '[{{json .Id}},[{{range .Mounts}}{{json .Source}},{{end}}null],{{json .Name}},{{json (index .Config.Labels "start-command.uuid")}},{{json .State.Status}}]';
    if (owner && (!owner.execution || !owner.name || !['exited', 'dead', 'created'].includes(owner.state) || !ids.includes(owner.containerId))) return false;
    for (let i = 0; i < ids.length; i += 64) {
      const batch = ids.slice(i, i + 64);
      const rows = (await docker(['inspect', '--type', 'container', '--format', format, '--', ...batch])).split('\n');
      if (rows.length !== batch.length) return false;
      for (const [n, row] of rows.entries()) {
        const [id, sources, name, execution, state] = JSON.parse(row);
        if (id !== batch[n] || !Array.isArray(sources) || sources.pop() !== null) return false;
        if (sources.some(source => typeof source !== 'string')) return false;
        if (owner && id === owner.containerId) {
          if (name !== '/' + owner.name || execution !== owner.execution || state !== owner.state) return false;
          continue;
        }
        if (sources.some(source => source.endsWith(suffix) || source.includes(suffix + '/') || source.endsWith('/.hive-mind-sqlite-forks'))) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
