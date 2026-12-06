/** Stage a package manager update before changing the active CLI. */
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { executeVersionProbe, withRuntimeProbe } from './agent-runtime-probe.lib.mjs';
import { readCodexStockManifest } from './codex-runtime-probe.lib.mjs';
import { agentCliPrunesOrphanSnapshots } from './agent.version-gates.lib.mjs';

const nextLink = command => path.join(path.dirname(command), `.hive-cli-${randomUUID()}`);
const versionNumber = text => String(text ?? '').match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u)?.[0];

export async function publishBunCliUpdate({ target, version, env, run, io, command, timeout }) {
  const previous = await io.readlink(command);
  const versions = path.join(path.dirname(path.dirname(command)), 'hive-mind-cli-versions');
  await io.mkdir(versions, { recursive: true, mode: 0o700 });
  const stage = await io.mkdtemp(path.join(versions, `${target.id}-`));
  const binDir = path.join(stage, 'bin');
  const temporary = nextLink(command);
  let published = false;
  try {
    await run('bun', ['install', '--backend=copyfile', '-g', `${target.package}@${version}`], {
      encoding: 'utf8',
      timeout,
      env: { ...env, BUN_INSTALL: stage, BUN_INSTALL_BIN: binDir, BUN_INSTALL_GLOBAL_DIR: path.join(stage, 'install/global') },
    });
    const staged = await io.realpath(path.join(binDir, target.binary));
    if (!staged.startsWith(`${stage}${path.sep}`)) throw new Error('The update resolved outside its staging directory.');
    if (target.id === 'codex') await readCodexStockManifest({ entrypoint: staged, version, searchPath: env.PATH });
    else {
      const { stdout } = await withRuntimeProbe(context => executeVersionProbe(staged, { ...context, maxBuffer: 64 * 1024 }), env.PATH);
      if (versionNumber(stdout) !== version) throw new Error('The staged CLI did not report the expected version.');
      if (target.id === 'agent' && !agentCliPrunesOrphanSnapshots(version)) throw new Error('The staged Agent release lacks the required snapshot cleanup support.');
    }
    if ((await io.readlink(command)) !== previous) throw new Error('The active CLI changed during the update.');
    await io.symlink(staged, temporary);
    await io.rename(temporary, command);
    published = true;
  } finally {
    if (!published) {
      await io.unlink(temporary).catch(() => {});
      await io.rm(stage, { recursive: true, force: true });
    }
  }
}

/** Claude's native installer switches a symlink. Retain the old binary during verification. */
export async function updateNativeClaude({ command, version, env, run, io, timeout }) {
  const previous = await io.realpath(command);
  const versionDirectory = path.join(env.HOME || os.homedir(), '.local/share/claude/versions');
  if (path.dirname(previous) !== versionDirectory || !(await io.lstat(command)).isSymbolicLink()) throw new Error('Claude Code is not a supported native installation for live updates.');
  const backup = path.join(versionDirectory, `.hive-previous-${randomUUID()}`);
  const temporary = nextLink(command);
  await io.link(previous, backup);
  try {
    await run(command, ['update'], { encoding: 'utf8', env, timeout });
    const { stdout } = await withRuntimeProbe(context => executeVersionProbe(command, { ...context, maxBuffer: 64 * 1024 }), env.PATH);
    if (versionNumber(stdout) !== version) throw new Error('The updated Claude Code did not report the expected version.');
  } catch (error) {
    await io.symlink(backup, temporary);
    await io.rename(temporary, command);
    throw error;
  }
  await io.unlink(backup).catch(() => {});
}
