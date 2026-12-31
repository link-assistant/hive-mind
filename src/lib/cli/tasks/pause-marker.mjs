/** Container-local marker: task shutdown must retain its workspace for resume. */
export const TASK_PAUSE_MARKER = '/tmp/hive-mind-task-paused';

import { stat } from 'node:fs/promises';

// Only a managed worker owns the marker. An unrelated host CLI must not
// honour another user's /tmp file. A resume removes it before exec.
export async function checkTaskStop(signal) {
  signal?.throwIfAborted();
  if (!process.env.HIVE_MIND_PARENT_SESSION_ID) return;
  const marker = await stat(TASK_PAUSE_MARKER).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  signal?.throwIfAborted();
  if (marker?.size === 0) throw new globalThis.DOMException('Task stopped by operator', 'AbortError');
}

export function guardTaskOperation(operation, signal) {
  return async (...args) => {
    await checkTaskStop(signal);
    const result = await operation(...args);
    await checkTaskStop(signal);
    return result;
  };
}
