/** Activate the package's native CLI after admission, without provider execution. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { locateNativeCommand as locate, nativeCommandRevision as revision } from './native-agent-command.mjs';

const refusal = () => new Error('The installed native Codex command could not be verified; installation and execution were refused.');

async function stockPackage(entrypoint, { allowHardLinks = false } = {}) {
  if (path.basename(entrypoint) !== 'codex.js' || path.basename(path.dirname(entrypoint)) !== 'bin') throw refusal();
  const root = path.dirname(path.dirname(entrypoint));
  const filename = path.join(root, 'package.json');
  const descriptor = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await descriptor.stat({ bigint: true });
    if (!before.isFile() || (!allowHardLinks && before.nlink !== 1n) || before.size <= 0n || before.size > 65536n) throw refusal();
    const buffer = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== before.size || revision(before) !== revision(await descriptor.stat({ bigint: true })) || revision(before) !== revision(await fs.lstat(filename, { bigint: true }))) throw refusal();
    const pkg = JSON.parse(buffer.subarray(0, bytesRead));
    if (pkg.name !== '@openai/codex') throw refusal();
    return { root, version: pkg.version, bin: pkg.bin };
  } finally {
    await descriptor.close();
  }
}

// Split storage selectors cannot be honored by the upstream CLI.
export function isStockCodexAllowed(env) {
  return (env.HIVE_MIND_ALLOW_STOCK_CODEX ?? '1') === '1' && ['CODEX_AUTH_HOME', 'HIVE_MIND_CODEX_AUTH_IDENTITY', 'CODEX_ROLLOUT_HOME', 'CODEX_SESSION_INDEX_HOME', 'CODEX_MESSAGE_HISTORY_HOME', 'CODEX_ROLLOUT_MAINTENANCE_HOME'].every(key => env[key] === undefined);
}

/** Identify the opted-in package-manager command without executing it. */
export async function verifyStockCodexCommand({ command = 'codex', searchPath = process.env.PATH, env = process.env } = {}) {
  const bin = await locate(command === 'codex' && env.HIVE_MIND_IMAGE_NATIVE_BIN && env.BUN_INSTALL ? path.join(env.BUN_INSTALL, 'bin', command) : command, searchPath);
  const entrypoint = await fs.realpath(bin);
  if (path.basename(entrypoint) !== 'codex.js') return null;
  try {
    // Bun may hard-link installed stock files to its cache. The package is the
    // operator's source of trust in stock mode, with no native attestation.
    const { root, version, bin: declared } = await stockPackage(entrypoint, { allowHardLinks: true });
    if (path.basename(root) !== 'codex' || path.basename(path.dirname(root)) !== '@openai' || declared?.codex !== 'bin/codex.js' || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw refusal();
    if (!(await fs.lstat(entrypoint)).isFile() || (await fs.realpath(bin)) !== entrypoint) throw refusal();
    return { root, version, entrypoint, command: bin, stock: true };
  } catch {
    throw new Error('The installed stock @openai/codex package could not be verified.');
  }
}

// Existing integrations use this admission only for split-storage requests.
export async function verifyNativeCodexCommand() {
  throw new Error('The installed native Codex command could not be verified. Back up the selected profile, migrate it to CODEX_HOME, unset split storage selectors and install upstream @openai/codex.');
}
