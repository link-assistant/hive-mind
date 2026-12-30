/** Private task configuration. Never follow a substituted config or truncate in place. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { TextDecoder } from 'node:util';

export async function readTaskConfig(file, io = fs, limit = 4 * 1024 * 1024) {
  const descriptor = await io.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await descriptor.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) throw new Error('Expected a bounded regular Codex configuration file.');
    const data = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await descriptor.read(data, 0, data.length, 0);
    const current = await io.lstat(file, { bigint: true });
    if (bytesRead !== Number(info.size) || info.ino !== current.ino || info.dev !== current.dev || info.ctimeNs !== current.ctimeNs) throw new Error('Codex configuration changed while being read.');
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally {
    await descriptor.close();
  }
}

export async function writeTaskConfig(file, text, io = fs) {
  const current = await io.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current && !current.isFile()) throw new Error('Refusing to replace a non-regular Codex task configuration.');
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await io.writeFile(temporary, text, { mode: 0o600, flag: 'wx', flush: true });
    await io.rename(temporary, file);
  } catch (error) {
    if (error.code !== 'EEXIST') await io.rm(temporary, { force: true });
    throw error;
  }
}
