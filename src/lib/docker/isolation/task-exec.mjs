// Imported by the executable itself. A successful ln or shell receipt cannot
// prove that exec found the requested binary. Do not propagate the marker to
// child tools or nested solves.
import { writeFile } from 'node:fs/promises';
const { HIVE_SETUP_ID: token, HIVE_MIND_PARENT_SESSION_ID: session } = process.env;
if (/^[0-9a-f]{32}$/.test(token) && /^[0-9a-f-]{36}$/.test(session)) {
  delete process.env.HIVE_SETUP_ID;
  const marker = '/tmp/hive-mind-disk-baseline-' + session + '.' + token + '.exec';
  try {
    await writeFile(marker, String(process.hrtime.bigint()), { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== 'EEXIST') console.warn('[startup] Cannot confirm CLI entry:', error.code);
  }
}
