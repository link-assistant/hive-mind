/** Global Git configuration projected into Docker-isolated tasks. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DOCKER_CONTAINER_HOME = '/home/box';
export const CONTAINER_LEGACY_GIT_CONFIG = path.posix.join(DOCKER_CONTAINER_HOME, '.gitconfig');
const containerGitDirectory = path.posix.join(DOCKER_CONTAINER_HOME, '.config/git');
const containerGitConfig = path.posix.join(containerGitDirectory, 'config');

/** Whether a host path exists without blocking the bot's event loop. */
export async function pathExists(target, io = fs) {
  try {
    await io.access(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

// An existing dangling link must not be the destination of a self-repair.
export async function readableGitConfig(target) {
  try {
    await fs.access(target, constants.R_OK);
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    try {
      await fs.lstat(target);
    } catch (probe) {
      if (probe?.code === 'ENOENT') return false;
      throw probe;
    }
    throw Object.assign(new Error('Unresolved Git config'), { code: 'ENOLINK' });
  }
}

function hostXdgGitConfig(env, homeDir) {
  return path.resolve(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'git', 'config');
}

/** The active global config sources in Git's default read order. */
export function resolveHostGitIdentityPaths({ env = process.env, homeDir = os.homedir() } = {}) {
  if (env.GIT_CONFIG_GLOBAL !== undefined) return env.GIT_CONFIG_GLOBAL ? [path.resolve(env.GIT_CONFIG_GLOBAL)] : [];
  return [hostXdgGitConfig(env, homeDir), path.join(homeDir, '.gitconfig')];
}

export async function planDockerGitConfig({ env = process.env, homeDir = os.homedir(), exists = pathExists } = {}) {
  const xdgConfig = hostXdgGitConfig(env, homeDir);
  const [xdgOrOverride, legacy] = resolveHostGitIdentityPaths({ env, homeDir });
  const readable = exists === pathExists ? readableGitConfig : exists;
  const [firstExists, legacyExists] = await Promise.all([xdgOrOverride && readable(xdgOrOverride), legacy && readable(legacy)]);
  const xdgDirectory = path.dirname(xdgConfig);
  const mount = xdgOrOverride === xdgConfig && (firstExists || (await exists(xdgDirectory))) ? { source: xdgDirectory, target: containerGitDirectory } : null;
  const hasOverride = env.GIT_CONFIG_GLOBAL !== undefined;
  const legacyCopies = legacyExists ? [{ source: legacy, target: CONTAINER_LEGACY_GIT_CONFIG }] : [];
  // With both default files present Git reads XDG first and ~/.gitconfig
  // second, and writes to ~/.gitconfig. Keep that order for private copies too.
  const global = !legacyExists && (hasOverride || firstExists) ? containerGitConfig : null;
  // A missing override or /dev/null deliberately selects an empty config.
  const source = firstExists && xdgOrOverride !== '/dev/null' ? xdgOrOverride : null;
  const copies = source || hasOverride ? [{ source, target: containerGitConfig }, ...legacyCopies] : legacyCopies;
  const privateConfig = { mount: null, copies, global };

  // A launcher can read its Git config even if the Docker daemon cannot mount
  // the directory, for example when it lives in the launcher's writable layer.
  return mount ? { mount, copies: legacyCopies, global, fallback: privateConfig } : privateConfig;
}

// Run as the task user and replace the destination atomically, including a
// possible image symlink. Neither the bytes nor Docker output enter task logs.
const installConfig = `
  set -eu
  umask 077
  dir=$(dirname -- "$1")
  mkdir -p -- "$dir"
  staging=$(mktemp "$dir/.hive-gitconfig.XXXXXX")
  trap 'rm -f -- "$staging"' EXIT
  cat > "$staging" || exit 73
  test "$(wc -c < "$staging")" -eq "$2" || exit 74
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git config --no-includes --file "$staging" --list >/dev/null 2>&1 || exit 65
  mv -fT -- "$staging" "$1"
`;

export async function copyDockerGitConfig(container, { source, target }, env = process.env) {
  const input = await fs.open(source ?? '/dev/null', constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await input.stat();
    if (source) {
      if (!stat.isFile()) throw Object.assign(new Error('Expected a regular global Git config file'), { code: stat.isDirectory() ? 'EISDIR' : 'EINVAL', syscall: 'fstat' });
    }
    const child = spawn('docker', ['exec', '-i', container, 'sh', '-c', installConfig, 'hive-gitconfig', target, String(stat.size)], {
      env,
      stdio: [input.fd, 'ignore', 'ignore'],
      signal: AbortSignal.timeout(30_000),
    });
    const [code] = await once(child, 'close');
    if (code === 65) throw Object.assign(new Error('Git rejected the staged configuration. Use hive-manager audit-config git legacy or xdg to verify the source before restoring a known-good copy. Authentication was not tested.'), { code: 'INVALID_GIT_CONFIG' });
    if (code === 73 || code === 74) throw Object.assign(new Error('Task Git configuration staging write was incomplete. The source was left intact.'), { code: 'EIO', syscall: 'write' });
    if (code !== 0) throw Object.assign(new Error('Docker could not install the task Git config'), { code: `DOCKER_EXIT_${code}` });
  } finally {
    await input.close();
  }
}
