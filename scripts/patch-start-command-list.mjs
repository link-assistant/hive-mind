import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Remove this backport once the pinned start-command includes start#283.
// Patch the installed CLI so bare `$ --list` and every caller reconcile the
// same on-disk execution records.
const root = process.argv[2];
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (version === '0.46.0') {
  const file = join(root, 'src', 'lib', 'status-formatter.js');
  const source = await readFile(file, 'utf8');
  const before = '          pause.persistPauseReconciliation(store, prepared);\n          return prepared;';
  const after = '          pause.persistPauseReconciliation(store, prepared);\n          persistContainerRemoval(store, record, prepared);\n          return prepared;';
  if (!source.includes(after)) {
    if (source.split(before).length !== 2) throw new Error('Could not locate start-command 0.46.0 list reconciliation.');
    const staged = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(staged, source.replace(before, after), { flag: 'wx' });
      await rename(staged, file);
    } finally {
      await rm(staged, { force: true });
    }
  }
}
