/** Stage a package manager update before changing the active CLI. */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { executeVersionProbe, probeEnvironment, withRuntimeProbe } from '../runtime-probe.mjs';
import { readCodexStockManifest } from '../codex/runtime-probe.mjs';
import { agentCliPrunesOrphanSnapshots } from '../version-gates.mjs';

const nextLink = command => path.join(path.dirname(command), `.hive-cli-${randomUUID()}`);
const versionNumber = text => text.trim().match(/^(?:(?:@link-assistant\/agent|agent|claude|qwen(?:-code)?|gemini(?:-cli)?|opencode|GitHub Copilot CLI)\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?: \(Claude Code\)|\.)?$/iu)?.[1];
const execFileAsync = promisify(execFile);

async function stageBunCli({ target, version, env, run, io, stage, timeout }) {
  const binDir = path.join(stage, 'bin');
  // The OpenCode wrapper selects and links the native binary in postinstall.
  const trust = target.package === '@opencode/cli' ? ['--trust'] : [];
  await run('bun', ['install', '--backend=copyfile', ...trust, '-g', `${target.package}@${version}`], {
    encoding: 'utf8',
    timeout,
    cwd: stage,
    env: { ...probeEnvironment(stage, env.PATH), BUN_INSTALL: stage, BUN_INSTALL_BIN: binDir, BUN_INSTALL_GLOBAL_DIR: path.join(stage, 'install/global') },
  });
  const staged = await io.realpath(path.join(binDir, target.binary));
  if (!staged.startsWith(`${stage}${path.sep}`)) throw new Error('The update resolved outside its staging directory.');
  return staged;
}

/** Verify a published Codex release without changing the active CLI or Codex home. */
export async function probePublishedCodex({ version, env = process.env, run = execFileAsync, io = fs, timeout = 120_000, inspect }) {
  const stage = await io.mkdtemp(path.join(await io.realpath(os.tmpdir()), 'hive-audit-codex-'));
  try {
    const entrypoint = await stageBunCli({ target: { package: '@openai/codex', binary: 'codex' }, version, env, run, io, stage, timeout });
    const manifest = await readCodexStockManifest({ entrypoint, version, searchPath: env.PATH });
    return inspect ? await withRuntimeProbe(context => inspect(entrypoint, context), env.PATH) : manifest;
  } finally {
    await io.rm(stage, { recursive: true, force: true });
  }
}

export async function publishBunCliUpdate({ target, version, env, run, io, command, timeout }) {
  const previous = await io.readlink(command);
  const versions = path.join(path.dirname(path.dirname(command)), 'hive-mind-cli-versions');
  await io.mkdir(versions, { recursive: true, mode: 0o700 });
  const stage = await io.mkdtemp(path.join(versions, `${target.id}-`));
  let keepRelease = false;
  try {
    const staged = await stageBunCli({ target, version, env, run, io, stage, timeout });
    if (target.id === 'codex') await readCodexStockManifest({ entrypoint: staged, version, searchPath: env.PATH });
    else {
      const { stdout } = await withRuntimeProbe(context => executeVersionProbe(staged, { ...context, maxBuffer: 64 * 1024 }), env.PATH);
      if (versionNumber(stdout) !== version) throw new Error('The staged CLI did not report the expected version.');
      if (target.id === 'agent' && !agentCliPrunesOrphanSnapshots(version)) throw new Error('The staged Agent release lacks the required snapshot cleanup support.');
    }
    await switchLauncher({
      io,
      command,
      previous,
      destination: staged,
      retain: () => {
        keepRelease = true;
      },
    });
  } finally {
    if (!keepRelease) await io.rm(stage, { recursive: true, force: true });
  }
}

async function switchLauncher({ io, command, previous, destination, retain }) {
  const temporary = nextLink(command);
  await io.symlink(destination, temporary);
  try {
    if ((await io.readlink(command)) !== previous) throw new Error('The active CLI changed during the update.');
    await io.rename(temporary, command);
    if ((await io.readlink(command)) !== destination) throw new Error('The active CLI switch was not confirmed.');
    retain?.();
  } catch (error) {
    // The rename may have succeeded even if its reply was lost. Retain the
    // release unless the original, unconsumed temporary link is accounted for.
    try {
      await io.unlink(temporary);
    } catch (cleanup) {
      retain?.();
      if (cleanup.code !== 'ENOENT') throw new AggregateError([error, cleanup], 'Could not reconcile the CLI switch.', { cause: cleanup });
    }
    throw error;
  }
}

/** Install into a disposable home so Claude cannot switch the live launcher before verification. */
export async function updateNativeClaude({ command, version, env, run, io, timeout }) {
  const previous = await io.readlink(command);
  const versionDirectory = await io.realpath(path.join(env.HOME || os.homedir(), '.local/share/claude/versions'));
  const installer = await io.realpath(command);
  if (path.dirname(installer) !== versionDirectory) throw new Error('Claude Code is not a supported native installation for live updates.');
  const stage = await io.mkdtemp(path.join(versionDirectory, '.hive-install-'));
  const destination = path.join(versionDirectory, version);
  const verify = async candidate => {
    if (!(await io.lstat(candidate)).isFile()) throw new Error('The Claude Code installer did not produce a native executable at the expected path.');
    const { stdout } = await withRuntimeProbe(context => executeVersionProbe(candidate, { ...context, maxBuffer: 64 * 1024 }), env.PATH);
    if (versionNumber(stdout) !== version) throw new Error('The staged Claude Code did not report the expected version.');
  };
  try {
    await run(installer, ['install', version], { encoding: 'utf8', cwd: stage, env: probeEnvironment(stage, env.PATH), timeout });
    const candidate = path.join(stage, '.local/share/claude/versions', version);
    await verify(candidate);
    try {
      await io.link(candidate, destination);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await verify(destination);
    }
    await switchLauncher({ io, command, previous, destination });
  } finally {
    await io.rm(stage, { recursive: true, force: true });
  }
}
