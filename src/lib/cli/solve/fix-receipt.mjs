// The parent may be interrupted between a successful solve and child.close.
// Record only normal exits, before the parent needs to acknowledge them.
import { getSolveNoChangesExitCode } from './exit-codes.mjs';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const receipt = process.env.HIVE_MIND_FIX_RECEIPT;
delete process.env.HIVE_MIND_FIX_RECEIPT;
if (/^[a-f0-9-]{36}\/[a-f0-9-]{36}$/.test(receipt)) {
  const path = join(homedir(), '.hive-mind', 'fix', receipt);
  process.once('exit', code => {
    if (code !== 0 && code !== getSolveNoChangesExitCode()) return;
    try {
      writeFileSync(path, String(code), { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) {
      console.warn('Cannot record solve exit:', error.message);
    }
  });
}
