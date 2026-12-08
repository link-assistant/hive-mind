import os from 'node:os';
import path from 'node:path';
import { prepareStorageDirectory } from '../storage-directory.lib.mjs';
import { codexStatePaths, isRoutedCodex, linkCodexTaskAuth, prepareCodexOperatorAuth } from './shared.mjs';

const home = os.homedir();
const codexHome = path.join(home, '.codex');
const { auth, sqlite } = codexStatePaths(home);
await prepareStorageDirectory(process.env.CODEX_SQLITE_HOME || sqlite);

if (!isRoutedCodex(process.env)) {
  if (process.env.HIVE_MIND_PARENT_SESSION_ID) {
    await prepareStorageDirectory(codexHome);
    await linkCodexTaskAuth(codexHome, auth);
  } else {
    await prepareCodexOperatorAuth(codexHome, auth);
  }
}
