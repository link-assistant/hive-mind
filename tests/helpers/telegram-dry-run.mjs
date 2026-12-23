// @hive-mind-test-skip
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bot = fileURLToPath(new URL('../../src/cli/telegram-bot.mjs', import.meta.url));

export function matchesDryRun({ status, error, signal, stdout, stderr }, expectedSuccess) {
  if (error || signal || status === null) return false;
  const success = stdout.includes('Dry-run mode: All validations passed');
  const invalid = /❌ Invalid (?:solve|hive)-overrides:/u.test(stderr);
  return expectedSuccess ? status === 0 && success && !invalid : status === 1 && invalid && !success;
}

export function runTest({ name: testName, args, shouldPass }, timeout = 15000) {
  // The arguments can contain bot tokens, including inside Links Notation.
  console.log(`\n--- Test: ${testName} ---`);
  const result = spawnSync(process.execPath, [bot, ...args], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  const passed = matchesDryRun(result, shouldPass);
  const reason = result.error?.message ?? `Exit ${result.signal ?? result.status}, expected ${shouldPass ? 'valid configuration' : 'invalid overrides'}`;
  console.log(`${passed ? '✅ PASSED' : '❌ FAILED'} - ${reason}`);
  if (!passed || process.env.VERBOSE) console.log(result.stdout, result.stderr);
  return { passed, reason, testName };
}
