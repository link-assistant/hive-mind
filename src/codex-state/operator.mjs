import os from 'node:os';
import path from 'node:path';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { ensureCodexHistory } from './storage-lock.mjs';
import { codexStatePaths, isRoutedCodex, linkCodexTaskAuth, prepareCodexOperatorAuth } from './shared.mjs';

const home = os.homedir();
const codexHome = path.join(home, '.codex');
const { auth, sqlite } = codexStatePaths(home);
const isTask = Boolean(process.env.HIVE_MIND_PARENT_SESSION_ID);
await ensureCodexHistory(sqlite, { verbose: process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' });

if (!isTask) {
  await prepareCodexOperatorAuth(codexHome, auth);
} else if (!isRoutedCodex(process.env)) {
  await prepareStorageDirectory(codexHome);
  await linkCodexTaskAuth(codexHome, auth);
}
process.stdout.write(`sqlite_home=${JSON.stringify(sqlite)}`);
