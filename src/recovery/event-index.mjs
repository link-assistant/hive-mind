// One cursor per execution attempt, maintained by the live monitor. Store
// counts and byte boundaries only. Readers never replay an overlapping tail.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { stripSessionLogPrefix } from '../lib/runtime/child-exit.mjs';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { readEvidence, writeEvidence } from './terminal.mjs';

const integer = value => Number.isSafeInteger(value) && value >= 0;
const indexDirectory = home => join(home || homedir(), '.hive-mind', 'state', 'event-index');
const name = (uuid, number, start) => (taskUuidPattern.test(uuid) && integer(number) && number > 0 && integer(start) ? uuid + '-' + number + '-' + start + '.json' : null);
const block = 256 * 1024;
const active = new Set();
export const reconnectEvent = event => event?.type === 'error' && typeof event.message === 'string' && /^Reconnecting\.{3}\s+\d+\/\d+/.test(event.message);
export const reconnectMessage = line => /^(?:\[STD(?:OUT|ERR)\]\s*)?Reconnecting\.\.\. waiting for network/.test(line);
function reconnectLine(raw) {
  if (!raw.includes('Reconnecting...')) return false;
  const line = stripSessionLogPrefix(raw).replace(/^\[STDOUT\]\s*/i, '');
  if (reconnectMessage(line)) return true;
  if (!line.startsWith('{')) return false;
  try {
    return reconnectEvent(JSON.parse(line));
  } catch {
    return false;
  }
}

async function fingerprint(file, offset, start) {
  const size = Math.min(128, offset - start);
  const data = Buffer.alloc(size);
  if ((await file.read(data, 0, size, offset - size)).bytesRead !== size) throw new Error('Concurrent log truncation');
  return createHash('sha256').update(data).digest('hex');
}
async function readIndex(home, key) {
  const state = await readEvidence(join(indexDirectory(home), key));
  if (state?.key === key && ['cursor', 'count', 'previous', 'rotations', 'origin'].every(k => integer(state[k])) && state.cursor >= state.origin && state.count <= state.cursor && typeof state.partial === 'boolean' && typeof state.dropping === 'boolean') return state;
}
const identity = stat => stat.dev + '/' + stat.ino;
const matches = async (file, stat, state) => state.file === identity(stat) && state.cursor <= stat.size && state.anchor === (await fingerprint(file, state.cursor, state.origin));

// Limit each pass and yield between chunks. Don't block polling on old output.
export async function indexSessionEvents(status, { home, verbose } = {}) {
  const { uuid, logPath, attemptNumber: number = (status.resumeCount ?? 0) + 1, attemptLogOffset: start = number === 1 ? 0 : null } = status;
  const key = name(uuid, number, start);
  if (!key || !logPath || active.has(key) || active.size >= 4) return;
  active.add(key);
  let file;
  try {
    file = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile()) return;
    const old = await readIndex(home, key);
    const same = old && (await matches(file, stat, old));
    if (same && old.cursor === stat.size) return;
    const origin = old ? 0 : start;
    if (!same && stat.size <= origin) return;
    const state = same ? old : { key, file: identity(stat), origin, cursor: origin, count: 0, previous: old ? old.previous + old.count : 0, rotations: old ? old.rotations + 1 : 0, partial: Boolean(old), dropping: false };
    const initial = state.cursor;
    const data = Buffer.alloc(Math.min(block, stat.size - initial));
    for (let batch = 0; batch < 4 && state.cursor < stat.size; batch++) {
      const size = Math.min(data.length, stat.size - state.cursor);
      if ((await file.read(data, 0, size, state.cursor)).bytesRead !== size) return;
      let from = 0;
      const chunk = data.subarray(0, size);
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, from)) {
        if (!state.dropping && reconnectLine(chunk.toString('utf8', from, i))) state.count++;
        state.dropping = false;
        from = i + 1;
      }
      if (!from) {
        if (size < block) break; // Retry a pending line after the next append.
        state.partial = true;
        state.dropping = true;
        from = size;
      }
      state.cursor += from;
      await setImmediate();
    }
    if (same && state.cursor === initial) return;
    state.anchor = await fingerprint(file, state.cursor, state.origin);
    await writeEvidence(indexDirectory(home), key, state);
  } catch (error) {
    if (verbose) console.warn('[monitor] Event index unavailable', error.code || 'unknown');
  } finally {
    active.delete(key);
    await file?.close().catch(() => {});
  }
}

export async function reconnectCoverage(task, attempt, excerpt, observed, { home } = {}) {
  const start = attempt.logOffset ?? (attempt.number === 1 ? 0 : null);
  const key = name(task.uuid, attempt.number, start);
  const { bounds } = excerpt;
  const state = key && (await readIndex(home, key));
  if (!state && !bounds?.partial) return;
  const scan = { from: bounds?.from ?? null, to: bounds?.to ?? null, complete: false };
  let count = bounds?.unterminated ? excerpt.text.split('\n').slice(0, -1).filter(reconnectLine).length : observed;
  if (state) {
    scan.indexedThrough = state.cursor;
    scan.rotations = state.rotations;
    scan.beforeRotation = state.previous;
    let file;
    try {
      file = await open(task.logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!bounds || !stat.isFile() || identity(stat) !== bounds.file || state.cursor > bounds.to || !(await matches(file, stat, state))) {
        scan.unverifiedIndex = state.count;
      } else {
        const overlap = Math.max(0, state.cursor - bounds.from);
        const suffix = Buffer.from(excerpt.text).subarray(overlap).toString().split('\n');
        // Unterminated records can still be in flight.
        suffix.pop();
        count = state.count + suffix.filter(reconnectLine).length;
        scan.complete = !state.partial && !bounds.short && state.cursor >= bounds.from && !bounds.unterminated;
      }
    } catch {
      scan.unverifiedIndex = state.count;
    } finally {
      await file?.close().catch(() => {});
    }
  }
  return { reconnectScan: scan, ...(integer(count) && { reconnects: count }) };
}
