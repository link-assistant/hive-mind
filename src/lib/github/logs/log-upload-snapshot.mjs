/**
 * Issue #4091: `/stop` must not lose the interrupted session's log.
 *
 * Docker sends SIGTERM and escalates to SIGKILL after the configured grace
 * period. Reprocessing a 114 MB log took 34 minutes in the original incident,
 * so even a longer grace period cannot replace a size bound.
 *
 * The upload is now bounded and size-aware:
 *
 *  - every successful upload of a log file records how many bytes it covered
 *    (`noteUploadedLogSize`);
 *  - on interrupt, only the bytes written since that upload are attached
 *    (`prepareInterruptedLogUpload`), capped at `maxBytes` (the newest bytes
 *    win). The tail is written next to the log and uploaded as a separate file
 *    whose first line says which byte range it covers.
 *
 * The file system is injectable so tests run without touching disk.
 */

import { promises as realFs } from 'node:fs';
import { randomUUID } from 'node:crypto';

/** Default cap of an interrupted-session tail: small enough to sanitize and upload within the stop grace period. */
export const DEFAULT_INTERRUPT_TAIL_MAX_BYTES = 2 * 1024 * 1024;

const uploadedSizes = new Map();

/** Remember that `bytes` bytes of `logFile` are on GitHub. Only grows. */
export const noteUploadedLogSize = (logFile, bytes) => {
  if (!logFile || !Number.isSafeInteger(bytes) || bytes < 0) return;
  uploadedSizes.set(logFile, Math.max(bytes, uploadedSizes.get(logFile) || 0));
};

/** Bytes of `logFile` covered by an earlier upload (0: none). */
export const getUploadedLogSize = logFile => uploadedSizes.get(logFile) || 0;

/** Tests only. */
export const resetUploadedLogSizesForTests = () => uploadedSizes.clear();

/** Size of a file, or null when it cannot be read. */
export const statLogSize = async (logFile, fs = realFs) => {
  try {
    return (await fs.stat(logFile)).size;
  } catch {
    return null;
  }
};

const mb = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Decide which part of `logFile` the interrupt handler uploads, and write it.
 *
 * @param {Object} options
 * @param {string} options.logFile
 * @param {number} [options.maxBytes]
 * @param {Object} [options.fs] - { stat, open, writeFile }
 * @returns {Promise<{ logFile: string, tail: boolean, fromByte: number, toByte: number, uploadedBefore: number, skippedBytes: number, description: string }>}
 *   `logFile` is the file to upload: the original when it is small and was never uploaded, otherwise a tail file.
 */
export const prepareInterruptedLogUpload = async ({ logFile, maxBytes = DEFAULT_INTERRUPT_TAIL_MAX_BYTES, fs = realFs } = {}) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('Invalid tail size');
  const size = await statLogSize(logFile, fs);
  const uploadedBefore = Math.min(getUploadedLogSize(logFile), size ?? 0);
  const whole = { logFile, tail: false, fromByte: 0, toByte: size ?? 0, uploadedBefore, skippedBytes: 0 };
  if (size == null || (uploadedBefore === 0 && size <= maxBytes)) return { ...whole, description: size == null ? 'the session log' : `the whole session log (${mb(size)})` };
  const fromByte = Math.max(uploadedBefore, size - maxBytes);
  const skippedBytes = fromByte - uploadedBefore;
  const length = size - fromByte;
  const buffer = Buffer.alloc(length);
  const handle = await fs.open(logFile, 'r');
  try {
    for (let offset = 0; offset < length;) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, fromByte + offset);
      if (!bytesRead) throw new Error('Short read while preparing interrupted log tail');
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const covered = uploadedBefore > 0 ? `since the last upload (bytes ${fromByte}–${size} of ${size}; the first ${mb(uploadedBefore)} were uploaded earlier)` : `the last ${mb(length)} (bytes ${fromByte}–${size} of ${size})`;
  const description = `the session log tail ${covered}${skippedBytes > 0 && uploadedBefore > 0 ? `, the oldest ${mb(skippedBytes)} of it skipped to fit the ${mb(maxBytes)} limit` : ''}`;
  const tailFile = `${logFile}.${randomUUID()}.interrupted-tail.log`;
  const cleanup = () => fs.rm(tailFile, { force: true });
  const destination = await fs.open(tailFile, 'wx', 0o600);
  try {
    try {
      await destination.writeFile(Buffer.concat([Buffer.from(`[hive-mind] Interrupted session: ${description}\n`), buffer]));
    } finally {
      await destination.close();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { logFile: tailFile, tail: true, fromByte, toByte: size, uploadedBefore, skippedBytes, description, cleanup };
};

export default { DEFAULT_INTERRUPT_TAIL_MAX_BYTES, noteUploadedLogSize, getUploadedLogSize, resetUploadedLogSizesForTests, statLogSize, prepareInterruptedLogUpload };
