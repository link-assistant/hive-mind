// The host owns this identity. Containers can see work and private data,
// never the generation record or the settlement and removal receipts.
import { randomUUID } from 'node:crypto';
import { lstat, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readRecord, writeEvidence } from '../recovery/evidence-file.mjs';
import { withCodexStorage } from './storage-lock.mjs';
import { privateAttempt } from './private.mjs';

const file = '.writer-generation.json';
const optional = async path =>
  lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });

export async function writerGeneration(root) {
  const path = join(root, file);
  const { dev, ino } = await lstat(root);
  // Legacy forks predate generation records. Their first attempt is
  // identified by the same device and inode as the private owner record.
  if (!(await optional(path))) return dev + ':' + ino;
  const record = await readRecord(path);
  if (record?.dev !== dev || record.ino !== ino || typeof record.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(record.id)) throw new Error('Invalid Codex writer generation');
  return record.id;
}

export async function restartWriter(root, before, owner) {
  const sqlite = dirname(root).slice(0, -'-forks'.length);
  const initial = await writerGeneration(root);
  const { readSettlement } = await import('./settlement.mjs');
  await withCodexStorage(sqlite, async ({ assertCurrent }) => {
    if ((await realpath(root)) !== root || (await writerGeneration(root)) !== initial) throw new Error('Codex writer changed before restart');
    const previous = await readSettlement(root);
    if ((previous && (previous.kind !== 'docker' || previous.owner !== before.name || previous.status !== 'retained')) || (await optional(join(root, '.finalizing'))) || (await optional(join(root, '.await-removal')))) throw new Error('Codex settlement pending or owner changed');
    const attempt = await privateAttempt(sqlite, basename(root), owner);
    if (attempt && !owner) throw new Error('Cannot verify private Codex writer ownership');
    const { dev, ino } = await lstat(root);
    await assertCurrent();
    // Invalidate before handing off even if no SQLite bytes changed.
    // Keep the previous durable archive, baseline, owner and all task files.
    for (const name of ['.merged-generation', '.settlement.json']) await rm(join(root, name), { force: true });
    await rm(join(sqlite, '.maintenance', 'settled', basename(root) + '.json'), { force: true });
    await writeEvidence(root, file, { id: randomUUID(), dev, ino, execution: before.execution, containerId: before.containerId, previousStart: before.started });
  });
}
