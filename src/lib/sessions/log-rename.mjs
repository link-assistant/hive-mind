#!/usr/bin/env node

/**
 * Session log renaming (Issue #2160)
 *
 * When an AI tool reports its session id, the run log is renamed to `<sessionId>.log` so that
 * the log file can be correlated with the tool session. The logic used to live inline in
 * src/lib/agents/tools/claude.mjs and depended on `getLogFile`/`setLogFile` being forwarded through every
 * caller. Restart/watch iterations (src/lib/github/solve/restart-shared.mjs) either omitted those
 * parameters or passed no-op stubs, which produced this on every restart iteration:
 *
 *   ⚠️ Could not rename log file: getLogFile is not a function
 *
 * Extracting the logic makes the failure mode explicit (a named reason instead of a TypeError)
 * and testable.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2160
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isSessionFileId } from './log-path.mjs';

async function report(log, ...args) {
  try {
    await log?.(...args);
  } catch {
    // The diagnostic sink can be the file being moved. Preserve the operation result.
  }
}

/**
 * Rename the current log file to `<sessionId>.log`.
 *
 * Never throws: every failure is returned as `{ ok: false, reason }` so callers can log it.
 *
 * @param {Object} params
 * @param {string} params.sessionId - Session id reported by the AI tool
 * @param {Function} params.getLogFile - Accessor returning the current log file path
 * @param {Function} params.setLogFile - Accessor updating the current log file path
 * @param {Function} [params.log] - Async logger
 * @param {Object} [params.fileSystem] - Injectable fs.promises replacement (tests)
 * @returns {Promise<{ok: boolean, reason?: string, error?: Error, sessionLogFile?: string}>}
 */
export const renameLogToSessionId = async ({ sessionId, getLogFile, setLogFile, log, fileSystem = fs }) => {
  if (!sessionId) return { ok: false, reason: 'missing_session_id' };
  if (!isSessionFileId(sessionId)) return { ok: false, reason: 'invalid_session_id' };
  if (typeof getLogFile !== 'function' || typeof setLogFile !== 'function') {
    // Issue #2160: a caller that forgot to forward the accessors. Report it as a real defect
    // instead of surfacing "getLogFile is not a function" as a mysterious warning.
    await report(log, '⚠️ Could not rename log file: log file accessors were not provided by the caller', { verbose: true });
    return { ok: false, reason: 'missing_log_file_accessors' };
  }

  let sessionLogFile;
  try {
    const currentLogFile = getLogFile();
    if (!currentLogFile) {
      await report(log, '⚠️ Could not rename log file: no current log file is configured', { verbose: true });
      return { ok: false, reason: 'no_current_log_file' };
    }

    const original = await fileSystem.lstat(currentLogFile);
    if (!original.isFile()) throw new Error('Expected a regular session log');
    sessionLogFile = path.join(path.dirname(currentLogFile), `${sessionId}.log`);
    if (sessionLogFile === currentLogFile) return { ok: true, reason: 'already_named', sessionLogFile };

    // A resumed session can have an older log. link() fails on collision and
    // keeps the active name usable until the accessor has accepted the new one.
    await fileSystem.link(currentLogFile, sessionLogFile);
    const verify = async file => {
      const stat = await fileSystem.lstat(file);
      if (stat.dev !== original.dev || stat.ino !== original.ino) throw new Error('Session log changed during rename');
    };
    await verify(sessionLogFile);
    if (getLogFile() !== currentLogFile) throw new Error('Active log changed during rename');
    await setLogFile(sessionLogFile);
    await verify(currentLogFile);
    await verify(sessionLogFile);
    if (getLogFile() !== sessionLogFile) throw new Error('Session log accessor update was not confirmed');
    await fileSystem.unlink(currentLogFile);
    await report(log, `📁 Log renamed to: ${sessionLogFile}`);
    return { ok: true, sessionLogFile };
  } catch (error) {
    await report(log, `⚠️ Could not rename log file: ${error.message}`, { verbose: true });
    return { ok: false, reason: 'rename_failed', error, sessionLogFile };
  }
};

export default { renameLogToSessionId };
