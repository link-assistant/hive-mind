/** Bounded descriptor-based admission of a dedicated native credential file. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const revision = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
export const absoluteCanonicalStoragePath = root => typeof root === 'string' && path.isAbsolute(root) && root !== path.parse(root).root && path.normalize(root) === root && !/[\0\r\n]/u.test(root);

export async function readCanonicalAuthFile(root, { configurationHome, expectedIdentity, filename, refused, allowMissing = false } = {}) {
  let directory;
  let descriptor;
  try {
    const assertSingleAuthority = async () => {
      if (!absoluteCanonicalStoragePath(configurationHome)) throw refused();
      if (configurationHome === root) return;
      const privateAuth = await fs.lstat(path.join(configurationHome, filename)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (privateAuth) throw refused();
    };
    if (!/^[a-zA-Z0-9_.-]+$/u.test(filename)) throw refused();
    await assertSingleAuthority();
    if (process.platform !== 'linux' || !absoluteCanonicalStoragePath(root) || (await fs.realpath(root)) !== root) throw refused();
    const owner = BigInt(process.getuid());
    directory = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const held = await directory.stat({ bigint: true });
    if (!held.isDirectory() || held.uid !== owner || (held.mode & 0o077n) !== 0n) throw refused();
    if (expectedIdentity !== undefined && (!/^[0-9]{1,20}:[0-9]{1,20}$/u.test(expectedIdentity) || expectedIdentity !== `${held.dev}:${held.ino}`)) throw refused();
    const assertVisibleAuthority = async () => {
      const visible = await fs.lstat(root, { bigint: true });
      if (!visible.isDirectory() || visible.dev !== held.dev || visible.ino !== held.ino || visible.uid !== owner || (visible.mode & 0o077n) !== 0n || (await fs.realpath(root)) !== root) throw refused();
      await assertSingleAuthority();
    };
    const anchored = `/proc/self/fd/${directory.fd}/${filename}`;
    descriptor = await fs.open(anchored, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (allowMissing && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!descriptor) {
      await assertVisibleAuthority();
      return undefined;
    }
    const before = await descriptor.stat({ bigint: true });
    if (!before.isFile() || before.uid !== owner || before.nlink !== 1n || (before.mode & 0o077n) !== 0n || before.size <= 0n || before.size > 1024n * 1024n) throw refused();
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await descriptor.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (BigInt(offset) !== before.size || revision(before) !== revision(await descriptor.stat({ bigint: true })) || revision(before) !== revision(await fs.lstat(anchored, { bigint: true }))) throw refused();
    await assertVisibleAuthority();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset)));
  } catch (error) {
    const rejection = refused();
    if (['EINVAL', 'EIO', 'ESTALE', 'ENOENT', 'EBUSY', 'EAGAIN'].includes(error.code)) rejection.code = error.code;
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') rejection.code = 'EINCOMPLETE';
    throw rejection;
  } finally {
    try {
      await descriptor?.close();
    } finally {
      await directory?.close();
    }
  }
}
