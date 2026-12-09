/**
 * Upload a session log from a short-lived child process (issue #4261, §9.1).
 *
 * The Telegram bot attaches a stopped/killed session's log to its pull request
 * after the fact. `attachLogToGitHub` reads, sanitizes and uploads it; inside
 * the bot that took four minutes for a 9.4 MB log and pushed the bot's RSS
 * from 203 MB to 582 MB, while every other session waited on the event loop.
 * Running it in its own `node` process keeps that heap — and any blow-up —
 * out of the bot, bounded by `--max-old-space-size`.
 *
 * Only JSON-serializable options cross the process boundary; the child brings
 * its own `$`, `log` and sanitizer. If the child cannot be started at all the
 * caller falls back in-process (the old behaviour); a child that ran and failed
 * is reported as a failed upload, never retried in the bot.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4261
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Line prefix the child prints with its JSON result. */
export const ATTACH_LOG_RESULT_PREFIX = 'HIVE_ATTACH_LOG_RESULT ';

/** Heap cap for the upload child, in MiB. */
export const ATTACH_LOG_CHILD_HEAP_MB = 768;

/** Upper bound for one upload (sanitize + gist/comment) before the child is killed. */
export const ATTACH_LOG_CHILD_TIMEOUT_MS = 20 * 60 * 1000;

const ENTRY_PATH = fileURLToPath(new URL('./attach-log-process-entry.mjs', import.meta.url));

/** Keep only the options a child process can receive. */
export function serializableAttachOptions(options = {}) {
  const out = {};
  for (const [key, value] of Object.entries(options || {})) {
    if (value === undefined || typeof value === 'function') continue;
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) continue;
    out[key] = value;
  }
  return out;
}

/**
 * @param {Object} options - attachLogToGitHub options (functions are dropped)
 * @param {Object} [deps]
 * @returns {Promise<{started: boolean, ok: boolean, error: string|null}>}
 */
export function attachLogInChildProcess(options, { spawnImpl = spawn, execPath = process.execPath, entryPath = ENTRY_PATH, heapMb = ATTACH_LOG_CHILD_HEAP_MB, timeoutMs = ATTACH_LOG_CHILD_TIMEOUT_MS, env = process.env, log = message => console.log(message) } = {}) {
  return new Promise(resolve => {
    let settled = false;
    let spawned = false;
    let result = null;
    let stderr = '';
    let pending = '';
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawnImpl(execPath, [`--max-old-space-size=${heapMb}`, entryPath], { stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (error) {
      resolve({ started: false, ok: false, error: error?.message || String(error) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill?.('SIGKILL');
      finish({ started: true, ok: false, error: `log upload child timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();
    const onLine = line => {
      if (line.startsWith(ATTACH_LOG_RESULT_PREFIX)) {
        try {
          result = JSON.parse(line.slice(ATTACH_LOG_RESULT_PREFIX.length));
        } catch {
          result = { ok: false, error: 'unparsable child result' };
        }
      } else if (line) {
        log(line);
      }
    };
    child.stdout?.on('data', chunk => {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) onLine(line);
    });
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    // `error` before `spawn` means the child never started (ENOENT, EACCES…), so
    // the caller may upload in-process. After `spawn` (e.g. a failed kill) the
    // child may already have uploaded, so it must not be retried.
    child.on('spawn', () => {
      spawned = true;
    });
    child.on('error', error => finish({ started: spawned, ok: false, error: error?.message || String(error) }));
    child.on('close', (code, signal) => {
      if (pending) onLine(pending);
      if (result) finish({ started: true, ok: result.ok === true, error: result.ok === true ? null : result.error || null });
      else finish({ started: true, ok: false, error: `log upload child exited (code ${code}${signal ? `, signal ${signal}` : ''})${stderr ? `: ${stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}` });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(serializableAttachOptions(options)));
  });
}
