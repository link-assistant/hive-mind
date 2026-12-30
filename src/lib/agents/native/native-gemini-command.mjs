/** Check the installed upstream package without executing its code. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { locateNativeCommand, nativeCommandRevision } from './native-agent-command.mjs';

export function assertGeminiStorageSupported(env) {
  if (['GEMINI_AUTH_HOME', 'GEMINI_HISTORY_HOME', 'HIVE_MIND_GEMINI_AUTH_IDENTITY', 'HIVE_MIND_GEMINI_HISTORY_IDENTITY'].some(key => env[key] !== undefined)) {
    throw Object.assign(new Error('Selected native Gemini storage or command is unavailable or unsafe. Back up the selected profile, migrate it to ~/.gemini and unset split storage selectors. Execution was refused.'), { code: 'NATIVE_GEMINI_STORAGE_VIOLATION' });
  }
}

export async function verifyNativeGeminiCommand({ command = 'gemini', searchPath = process.env.PATH, env = process.env } = {}) {
  assertGeminiStorageSupported(env);
  const refuse = () => new Error('The installed native Gemini command could not be verified. Installation and execution were refused. Reinstall upstream @google/gemini-cli.');
  try {
    const bin = await locateNativeCommand(command === 'gemini' && env.HIVE_MIND_IMAGE_NATIVE_BIN && env.BUN_INSTALL ? path.join(env.BUN_INSTALL, 'bin', command) : command, searchPath);
    const entrypoint = await fs.realpath(bin);
    const root = path.dirname(path.dirname(entrypoint));
    if (!root.endsWith(path.sep + path.join('@google', 'gemini-cli')) || path.relative(root, entrypoint) !== 'bundle/gemini.js') throw refuse();
    // Legacy generations retained the upstream package name and version.
    if (
      await fs.lstat(path.join(root, '.hive-native-package.json')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      })
    )
      throw refuse();
    const file = path.join(root, 'package.json');
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size <= 0n || stat.size > 65536n) throw refuse();
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (BigInt(bytesRead) !== stat.size || nativeCommandRevision(stat) !== nativeCommandRevision(await fs.lstat(file, { bigint: true }))) throw refuse();
      const pkg = JSON.parse(bytes.subarray(0, bytesRead));
      if (pkg.name !== '@google/gemini-cli' || pkg.bin?.gemini !== 'bundle/gemini.js' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(pkg.version)) throw refuse();
      if (!(await fs.lstat(entrypoint)).isFile() || (await fs.realpath(bin)) !== entrypoint) throw refuse();
      return { root, entrypoint, command: bin, version: pkg.version, stock: true };
    } finally {
      await handle.close();
    }
  } catch {
    throw refuse();
  }
}
