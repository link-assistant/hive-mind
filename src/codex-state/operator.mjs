import os from 'node:os';
import path from 'node:path';
import { prepareStorageDirectory } from '../storage-directory.lib.mjs';
import { importCodexSqliteState } from './sqlite.mjs';
import { codexStatePaths, isRoutedCodex, linkCodexTaskAuth, prepareCodexOperatorAuth } from './shared.mjs';

const home = os.homedir();
const codexHome = path.join(home, '.codex');
const { auth, sqlite } = codexStatePaths(home);
const sqliteHome = process.env.CODEX_SQLITE_HOME || sqlite;
const isTask = Boolean(process.env.HIVE_MIND_PARENT_SESSION_ID);
await prepareStorageDirectory(sqliteHome);
if (!process.env.CODEX_SQLITE_HOME && !isTask) await importCodexSqliteState(codexHome, sqliteHome);

if (!isTask) {
  await prepareCodexOperatorAuth(codexHome, auth);
} else if (!isRoutedCodex(process.env)) {
  await prepareStorageDirectory(codexHome);
  await linkCodexTaskAuth(codexHome, auth);
}
process.stdout.write(`sqlite_home=${JSON.stringify(sqliteHome)}`);
