// Run inside the maintenance child so the fault reaches the actual copy.
import fs from 'node:fs/promises';
import path from 'node:path';
const copy = fs.copyFile;
const remove = fs.rm;
fs.copyFile = async (from, to, ...args) => {
  if (path.basename(path.dirname(to)) === 'work') throw Object.assign(new Error('copy failed'), { code: 'EBUSY' });
  return copy(from, to, ...args);
};
fs.rm = async (target, opts) => {
  if (path.basename(target) === 'attempt') throw Object.assign(new Error('remove failed'), { code: 'EPERM' });
  return remove(target, opts);
};
await import('../../src/codex-state/maintenance/worker.mjs');
