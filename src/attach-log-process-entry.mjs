#!/usr/bin/env node
/**
 * Child-process entry for {@link attachLogInChildProcess} (issue #4261): reads
 * attachLogToGitHub options as JSON on stdin, uploads, and prints one
 * `HIVE_ATTACH_LOG_RESULT {...}` line.
 */

import { ATTACH_LOG_RESULT_PREFIX } from './attach-log-process.lib.mjs';

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const report = value => process.stdout.write(`${ATTACH_LOG_RESULT_PREFIX}${JSON.stringify(value)}\n`);

try {
  const options = JSON.parse((await readStdin()) || '{}');
  if (typeof globalThis.use === 'undefined') {
    const { ensureUseM } = await import('./use-m-bootstrap.lib.mjs');
    await ensureUseM();
  }
  const [{ attachLogToGitHub }, { sanitizeLogContent }] = await Promise.all([import('./github.lib.mjs'), import('./token-sanitization.lib.mjs')]);
  const { $ } = await globalThis.use('command-stream');
  const ok = await attachLogToGitHub({ ...options, $, log: async message => console.log(message), sanitizeLogContent });
  report({ ok: ok !== false, error: null });
  process.exit(0);
} catch (error) {
  report({ ok: false, error: error?.message || String(error) });
  process.exit(1);
}
