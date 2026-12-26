/** Read the selected native credential authority without private-home fallback. */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { absoluteCanonicalStoragePath, readCanonicalAuthFile } from '../../auth/canonical-auth-file.mjs';

const refused = () => new Error('Canonical Codex authentication storage is unavailable or unsafe.');
export const isReservedCodexAuthority = (root, configurationHome) => typeof root === 'string' && typeof configurationHome === 'string' && root === path.join(configurationHome, '.hive-mind-auth');

export function selectedCodexAuthHome(env = process.env) {
  if (env.CODEX_AUTH_HOME === undefined) {
    if (env.HIVE_MIND_CODEX_AUTH_IDENTITY !== undefined) throw refused();
    return null;
  }
  const root = env.CODEX_AUTH_HOME;
  if (!absoluteCanonicalStoragePath(root)) throw refused();
  return root;
}

export async function readCanonicalCodexAuth(root, { configurationHome, expectedIdentity } = {}) {
  if (typeof root !== 'string' || typeof configurationHome !== 'string' || configurationHome.startsWith(`${root}${path.sep}`)) throw refused();
  if (root.startsWith(`${configurationHome}${path.sep}`) && !isReservedCodexAuthority(root, configurationHome)) throw refused();
  return readCanonicalAuthFile(root, { configurationHome, expectedIdentity, filename: 'auth.json', refused });
}

// prepareCodexOperatorAuth installs exactly this relative link. Version the
// regular file behind it without relaxing O_NOFOLLOW for any cache consumer.
const operatorHome = () => process.env.CODEX_HOME || path.join(homedir(), '.codex');
export const operatorAuthDirectory = () => path.join(operatorHome(), '.hive-mind-auth');

export async function resolveCodexLimitsAuthPath(authPath) {
  if (selectedCodexAuthHome() || authPath !== path.join(operatorHome(), 'auth.json')) return authPath;
  return resolveOperatorLink(authPath);
}

async function resolveOperatorLink(authPath, retries = 2) {
  try {
    const before = await lstat(authPath);
    if (before.isFile()) return authPath;
    if (!before.isSymbolicLink() || (await readlink(authPath)) !== '.hive-mind-auth/auth.json') throw refused();
    return path.join(operatorAuthDirectory(), 'auth.json');
  } catch (error) {
    if (!['EINVAL', 'EIO', 'ESTALE', 'ENOENT', 'EBUSY', 'EAGAIN'].includes(error.code)) throw error;
    if (!retries) {
      if (error.code === 'ENOENT') return authPath;
      throw error;
    }
    await delay(25 * (3 - retries));
    return resolveOperatorLink(authPath, retries - 1);
  }
}

export async function readOperatorCodexAuth() {
  const root = operatorAuthDirectory();
  const link = path.join(operatorHome(), 'auth.json');
  if ((await resolveCodexLimitsAuthPath(link)) !== path.join(root, 'auth.json')) throw refused();
  return readCanonicalCodexAuth(root, { configurationHome: root });
}

export const unavailableCodexStorage = error => ({
  success: false,
  failureKind: 'storage',
  cause: ['EINVAL', 'EIO', 'ESTALE', 'EBUSY', 'EAGAIN'].includes(error.code) ? 'transient' : 'unsafe',
  error: 'Codex storage unavailable. Waiting for a validated source.',
});
