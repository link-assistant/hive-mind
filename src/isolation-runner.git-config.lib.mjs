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
export const pathExists = target =>
  fs.access(target).then(
    () => true,
    () => false
  );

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
  const [firstExists, legacyExists] = await Promise.all([xdgOrOverride && exists(xdgOrOverride), legacy && exists(legacy)]);
  const xdgDirectory = path.dirname(xdgConfig);
  const mount = xdgOrOverride === xdgConfig && (firstExists || (await exists(xdgDirectory))) ? { source: xdgDirectory, target: containerGitDirectory } : null;
  const hasOverride = env.GIT_CONFIG_GLOBAL !== undefined;

  if (legacyExists) {
    // With an unredirected host, Git reads XDG defaults first and ~/.gitconfig
    // second, and writes to ~/.gitconfig. Preserve that intentional layering.
    return { mount, copy: { source: legacy, target: CONTAINER_LEGACY_GIT_CONFIG }, global: null };
  }
  if (mount && (firstExists || hasOverride)) return { mount, copy: null, global: containerGitConfig };
  if (!hasOverride) return { mount, copy: null, global: null };

  // Copy direct configs into the task without exposing the file's parent
  // directory (typically the operator's home). A missing override or /dev/null
  // deliberately selects an empty config instead of an unrelated identity.
  const source = firstExists && xdgOrOverride !== '/dev/null' ? xdgOrOverride : null;
  return { mount: null, copy: { source, target: containerGitConfig }, global: containerGitConfig };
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
  cat > "$staging"
  mv -fT -- "$staging" "$1"
`;

export async function copyDockerGitConfig(container, { source, target }, env = process.env) {
  const input = await fs.open(source ?? '/dev/null', constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (source && !(await input.stat()).isFile()) throw new Error('Expected a regular global Git config file');
    const child = spawn('docker', ['exec', '-i', container, 'sh', '-c', installConfig, 'hive-gitconfig', target], {
      env,
      stdio: [input.fd, 'ignore', 'ignore'],
      signal: AbortSignal.timeout(30_000),
    });
    const [code] = await once(child, 'close');
    if (code !== 0) throw new Error('Docker could not install the task Git config');
  } finally {
    await input.close();
  }
}
