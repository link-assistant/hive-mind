/** Read the selected native credential authority without private-home fallback. */
import path from 'node:path';
import { operatorEntry, retryStorageRead } from './operator-storage.mjs';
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
  return retryStorageRead(() => readCanonicalAuthFile(root, { configurationHome, expectedIdentity, filename: 'auth.json', refused }));
}

// prepareCodexOperatorAuth installs exactly this relative link. Version the
// regular file behind it without relaxing O_NOFOLLOW for any cache consumer.
const operatorHome = () => process.env.CODEX_HOME || path.join(homedir(), '.codex');
export const operatorAuthDirectory = () => path.join(operatorHome(), '.hive-mind-auth');

export async function resolveCodexLimitsAuthPath(authPath) {
  if (selectedCodexAuthHome() || authPath !== path.join(operatorHome(), 'auth.json')) return authPath;
  const target = path.join(operatorAuthDirectory(), 'auth.json');
  const { current, linked } = await operatorEntry(authPath, target);
  if (!current || current.isFile()) return authPath;
  if (!linked) throw refused();
  return target;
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
  cause: error.code === 'ENOENT' ? 'missing' : error instanceof SyntaxError || error.code === 'EINCOMPLETE' ? 'incomplete' : ['EINVAL', 'EIO', 'ESTALE', 'EBUSY', 'EAGAIN'].includes(error.code) ? 'transient' : 'unsafe',
  error: 'Codex storage unavailable. Waiting for a validated source.',
});
