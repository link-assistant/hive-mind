import { constants, promises as fs } from 'node:fs';
import { TextDecoder } from 'node:util';
export const MAX_PROJECTED_BYTES = 1024 * 1024;

// Only messages constructed without operator config values or paths may use
// this class. Launch diagnostics can appear in Telegram or a task report.
export class ToolProviderProjectionError extends Error {
  code = 'PROVIDER_CONFIG';
}

export async function readRegularFileText(filePath, fsImpl = fs) {
  let handle;
  try {
    handle = await fsImpl.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_PROJECTED_BYTES) throw new ToolProviderProjectionError('Expected a regular provider file of at most 1 MiB.');
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) throw new ToolProviderProjectionError('Invalid provider file read.');
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new ToolProviderProjectionError('Provider file changed during projection. Retry with stable settings.');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!handle && error?.code === 'ENOENT') return null;
    if (error instanceof ToolProviderProjectionError) throw error;
    const reason = ['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EIO', 'EMFILE', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error?.code) ? error.code : 'read failed';
    throw new ToolProviderProjectionError(`Cannot read or close provider file (${reason}). Check access and encoding.`);
  }
}
