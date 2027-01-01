import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { readRecord, writeEvidence } from '../../recovery/evidence-file.mjs';

// An explicit in-place restart can reuse both the name and execution UUID.
// Notification retries must never change this key.
export function attemptKey(name, info) {
  const start = info.startTime && new Date(info.startTime);
  const at = start && Number.isFinite(start.getTime()) ? start.toISOString() : null;
  return JSON.stringify([name, info.executionUuid || at, info.launchAttempt, info.stopResumeCount || 0, at]);
}

export function replacedAttempt(current, incoming) {
  if (!current) return false;
  if (incoming.executionUuid && current.executionUuid && incoming.executionUuid !== current.executionUuid) return true;
  return ['launchAttempt', 'stopResumeCount'].some(key => Number.isInteger(incoming[key]) && Number.isInteger(current[key]) && incoming[key] !== current[key]) || Boolean(incoming.startTime && current.startTime && new Date(incoming.startTime).getTime() !== Date.parse(current.startTime));
}

export function terminalLedger(dir) {
  const directory = resolve(dir, 'terminal');
  const filename = key => createHash('sha256').update(key).digest('hex') + '.json';
  async function read(name, info) {
    if (!info.executionUuid && !info.startTime) return;
    const key = attemptKey(name, info);
    try {
      const receipt = await readRecord(join(directory, filename(key)));
      if (receipt?.key !== key) throw new Error('Invalid terminal outcome');
      return receipt;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  async function record(name, info, exitCode, status) {
    if (!info.executionUuid && !info.startTime) return true;
    const key = attemptKey(name, info);
    const receipt = { key, exitCode: exitCode ?? null, status: status ?? null, notifiedAt: info.completionNotifiedAt ?? null, retained: Boolean(info.retainedForResume), recordedAt: new Date().toISOString() };
    try {
      await writeEvidence(directory, filename(key), receipt, { exclusive: true });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await read(name, info);
      // A later removal cannot replace the original outcome with null.
      if (existing.retained && !receipt.retained) await writeEvidence(directory, filename(key), { ...existing, retained: false, removedAt: receipt.recordedAt });
      return false;
    }
  }
  async function reconcile(name, info) {
    const receipt = await read(name, info);
    if (!receipt) return true;
    if (!receipt.retained) return false;
    Object.assign(info, { retainedForResume: true, completionRecordedFor: receipt.key, completionNotifiedAt: receipt.notifiedAt, completionExitCode: receipt.exitCode, completionStatus: receipt.status });
    return true;
  }
  return { record, read, reconcile };
}
