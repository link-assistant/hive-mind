import { randomFill, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
const fill = promisify(randomFill);

// Keep four 512 KiB writes in reserve on the same filesystem. Only the
// monitor owns the descriptor. A crash or handover releases it automatically.
async function reserve(directory) {
  const path = join(directory, '.' + randomUUID());
  const file = await open(path, 'wx', 0o600);
  try {
    await unlink(path);
    const chunk = Buffer.alloc(65536);
    // Sparse or zero-filled files may reserve no physical space.
    for (let index = 0; index < 32; index++) await file.writeFile(await fill(chunk));
    await file.sync();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function checkpointStore(directory, write) {
  let file;
  let retryAt = 0;
  async function close() {
    const active = file;
    file = undefined;
    await active?.close();
  }
  async function save(name, value) {
    try {
      await write(name, value);
    } catch (error) {
      if (!file || !['ENOSPC', 'EDQUOT'].includes(error.code)) throw error;
      await close();
      retryAt = performance.now() + 60000;
      console.warn('[capacity] Checkpoint reserve released. Verify physical storage and quota.');
      await write(name, value);
    }
    if (name !== 'current' || !value.ready || file || performance.now() < retryAt) return;
    try {
      file = await reserve(directory);
    } catch (error) {
      retryAt = performance.now() + 60000;
      console.warn('[capacity] Checkpoint reserve unavailable', error.code || error.name);
    }
  }
  return { save, close, reserved: () => !!file };
}
