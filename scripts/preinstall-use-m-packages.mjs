#!/usr/bin/env node

// Pre-install the pinned packages that src/ modules load via `use-m` at import
// time. Without this, every test file that imports those modules races on
// `npm install -g command-stream` and friends, which intermittently
// fails on GitHub-hosted runners with `ENOTEMPTY: directory not empty, rmdir`
// (see issue #1724, run 25109962685). use-m has no retry of its own.
//
// Once a package is installed at the latest version, use-m's
// ensurePackageInstalled returns early, so the test never touches `npm install`.

import { exec, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNetworkRetryWindow } from '../src/lib/network/retry-window.mjs';
import { describeTransientError } from '../src/lib/runtime/errors/transient-errors.mjs';
import { installAliasWithoutBinLinks, USE_M_PACKAGE_VERSIONS } from '../src/lib/runtime/modules/use-with-retry.mjs';

const execAsync = promisify(exec);

const PACKAGES = Object.entries(USE_M_PACKAGE_VERSIONS);

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 1000;
const VERBOSE = process.env.PREINSTALL_USE_M_VERBOSE === '1' || process.env.RUNNER_DEBUG === '1';

const log = (message, ...rest) => {
  process.stdout.write(`[preinstall-use-m] ${message}\n`);
  if (rest.length) process.stdout.write(`${rest.join(' ')}\n`);
};
const debug = (message, ...rest) => {
  if (!VERBOSE) return;
  process.stdout.write(`[preinstall-use-m][debug] ${message}\n`);
  if (rest.length) process.stdout.write(`${rest.join(' ')}\n`);
};

export const aliasForPackage = (packageName, version = USE_M_PACKAGE_VERSIONS[packageName] ?? 'latest') => `${packageName.replace('@', '').replace('/', '-')}-v-${version}`;

function npmFailureKind(error) {
  if (error?.signal || error?.killed) return null;
  const { text, category } = describeTransientError(error);
  if (/\b(?:E40[0134]|EACCES|ERESOLVE|ENOSPC|EROFS|EDQUOT|EINTEGRITY|ETARGET|EAUTH|EOTP)\b|permission denied|authentication failed/i.test(text)) return null;
  if (category === 'network' || category === 'git-transport') return 'network';
  if (/\b(?:ENOTEMPTY|EBUSY|EPERM|ENOENT.*rmdir|E(?:429|50[0234]))\b|(?:npm (?:error|ERR!)|HTTP) (?:429|50[0234])\b/i.test(text)) return 'temporary';
  return null;
}

export const isRetryableNpmError = error => npmFailureKind(error) !== null;

export const computeBackoffMs = (attempt, baseDelayMs = BASE_DELAY_MS) => baseDelayMs * 2 ** (attempt - 1);

// Keep short retry limits for filesystem races and registry responses.
// An explicit attempt limit also applies to connection failures.
export function createNpmRetry({ attempts, fallbackAttempts, networkRetryBudgetMs, baseDelayMs, sleeper, logRetry }) {
  const window = createNetworkRetryWindow({ networkRetryBudgetMs });
  return async (error, attempt) => {
    const kind = npmFailureKind(error);
    if (!kind || (attempts !== undefined && attempt >= attempts)) return false;
    const transport = kind === 'network';
    if (!transport && attempt >= (attempts ?? fallbackAttempts)) return false;
    const delayMs = transport ? window.next(attempt, baseDelayMs) : computeBackoffMs(attempt, baseDelayMs);
    if (delayMs === null) return false;
    logRetry(`Transient npm failure, retrying in ${delayMs}ms`);
    await sleeper(delayMs);
    return !transport || !window.expired();
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const installWithRetry = async ({ packageName, version = USE_M_PACKAGE_VERSIONS[packageName] ?? 'latest', alias, globalRoot, runner = execAsync, repairBinLinkConflict = installAliasWithoutBinLinks, attempts, networkRetryBudgetMs, baseDelayMs = BASE_DELAY_MS, sleeper = sleep }) => {
  const verifyAlias = async () => {
    const manifest = JSON.parse(await readFile(join(globalRoot, alias, 'package.json'), 'utf8'));
    if (manifest.name !== packageName || !manifest.version || (version !== 'latest' && manifest.version !== version)) throw new Error('Unexpected npm alias identity');
  };
  const specifier = `${packageName}@${version}`;
  // use-m imports modules and never needs their global CLI links. Disabling
  // bin links lets pinned aliases coexist with an older `-v-latest` alias
  // during upgrades (otherwise npm fails with EEXIST for packages such as zx).
  const command = `npm install -g --no-bin-links ${alias}@npm:${specifier}`;
  const retry = createNpmRetry({ attempts, fallbackAttempts: MAX_ATTEMPTS, networkRetryBudgetMs, baseDelayMs, sleeper, logRetry: debug });
  for (let attempt = 1; ; attempt++) {
    try {
      debug(`attempt ${attempt}: ${command}`);
      await runner(command);
      if (globalRoot) await verifyAlias();
      log(`✅ installed ${specifier} as ${alias} (attempt ${attempt})`);
      return { ok: true, attempt };
    } catch (error) {
      log(`⚠️  attempt ${attempt} failed for ${packageName}: ${error.message?.split('\n')[0] || error}`);
      debug('stderr:', error.stderr || '(none)');
      debug('stdout:', error.stdout || '(none)');
      if (!error.signal && !error.killed && /\bEEXIST\b/.test(`${error.stderr || ''}${error.message || ''}`)) {
        try {
          await repairBinLinkConflict({ specifier, globalRoot, error });
          await verifyAlias();
          log(`✅ installed ${specifier} as ${alias} without replacing an unrelated package binary`);
          return { ok: true, attempt, recovered: true };
        } catch (repairError) {
          debug(`safe bin-link repair was not applicable: ${repairError.message}`);
        }
      }
      if (globalRoot && npmFailureKind(error) === 'temporary' && /\b(?:ENOTEMPTY|EBUSY|ENOENT.*rmdir)\b/i.test(describeTransientError(error).text)) {
        try {
          await verifyAlias();
          log(`ℹ️  ${alias} already present in ${globalRoot}; treating as success despite npm error`);
          return { ok: true, attempt, recovered: true };
        } catch (verificationError) {
          debug('alias verification failed:', verificationError.code ?? verificationError.name);
        }
      }
      if (!(await retry(error, attempt))) {
        log(`❌ giving up on ${specifier} after ${attempt} attempt(s)`);
        return { ok: false, attempt, error };
      }
    }
  }
};

const getNpmGlobalRoot = () => {
  try {
    return execSync('npm root -g', { encoding: 'utf8' }).trim();
  } catch (error) {
    log(`⚠️  could not determine npm global root: ${error.message}`);
    return '';
  }
};

const main = async () => {
  if (process.env.SKIP_PREINSTALL_USE_M === '1') {
    log('skipping (SKIP_PREINSTALL_USE_M=1)');
    return;
  }
  const globalRoot = getNpmGlobalRoot();
  if (!globalRoot) throw new Error('Cannot verify pinned npm packages without the global root');
  log(`global root: ${globalRoot}`);
  const failures = [];
  for (const [packageName, version] of PACKAGES) {
    const alias = aliasForPackage(packageName, version);
    const result = await installWithRetry({ packageName, version, alias, globalRoot });
    if (!result.ok) failures.push({ packageName, error: result.error });
  }
  if (failures.length) {
    log(`❌ ${failures.length} package(s) failed: ${failures.map(f => f.packageName).join(', ')}`);
    process.exit(1);
  }
  log(`✅ all ${PACKAGES.length} pinned use-m packages pre-installed`);
};

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('preinstall-use-m-packages.mjs');
if (isMain) {
  main().catch(error => {
    log(`fatal: ${error.message}`);
    process.exit(1);
  });
}
