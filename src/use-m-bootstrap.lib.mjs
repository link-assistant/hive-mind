#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { fetchWithRetry } from './network-retry.lib.mjs';
import { USE_M_PACKAGE_VERSIONS, wrapUseWithRetry } from './use-with-retry.lib.mjs';
import { wrapUseWithSingleFlight } from './use-m-single-flight.lib.mjs';

// Both URLs are immutable and use independent CDNs. A mutable `latest` URL
// allowed an upstream publication to change unchanged CI runs (issue #2150).
export const USE_M_BOOTSTRAP_URL = 'https://unpkg.com/use-m@8.18.2/use.js';
// Issue #2113: the fallback previously pinned 8.13.8 — the last release *without* any
// corrupt-alias self-healing. A CDN hiccup therefore silently downgraded every
// dependency import to the least resilient loader available. 8.14.4 is the first
// release that both repairs corrupt aliases (8.14.3, use-m #66/#67) and removes
// them with a retry budget (8.14.4, use-m #68), so the degraded path now keeps
// upstream recovery instead of losing it. 8.15.0 (use-m #70, the report filed
// from this issue) additionally serialises installs of one alias across
// processes with its own `.use-m/<alias>.lock` plus a post-install marker, so
// the pinned bootstraps now carry upstream prevention too — verified with the
// standalone reproduction: 8.14.4 fails 22/24 concurrent loads, 8.15.0 fails
// 0/24 (docs/case-studies/issue-2113/raw/experiment-upstream-use-m-8.15.0-fixed.log).
// 8.16.0 keeps that locking and also preserves packages that legitimately
// expose the same binary name through multiple dependency aliases (use-m #73).
// 8.16.1 additionally makes npm registry resolution resilient to transient
// response and network failures (use-m #52/#53).
export const USE_M_BOOTSTRAP_FALLBACK_URL = 'https://cdn.jsdelivr.net/npm/use-m@8.18.2/use.js';

const isMissingUseMBundle = code => /^Not found: \/use-m@[^/]+\/use\.js\s*$/.test(code.trim());

const readBootstrapResponse = async (response, url) => {
  const code = await response.text();
  if (response.ok !== false && !isMissingUseMBundle(code)) return code;
  throw new Error(`use-m bootstrap was not available at ${url}: ${code.slice(0, 120)}`);
};

const fetchBootstrap = (url, { fetcher = globalThis.fetch, sleepImpl, log, timeoutMs = 10_000 }) => fetchWithRetry(url, {}, { attemptTimeoutMs: timeoutMs, maxAttempts: url === USE_M_BOOTSTRAP_URL ? 3 : undefined, fetchImpl: fetcher, sleepImpl, log, read: response => readBootstrapResponse(response, url) });

async function loadFromMirrors(options, load) {
  try {
    return await load(await (options.fetchUseMCode?.() ?? fetchBootstrap(USE_M_BOOTSTRAP_URL, options)));
  } catch (primaryError) {
    options.log?.(`use-m primary bootstrap failed, trying ${USE_M_BOOTSTRAP_FALLBACK_URL}`);
    try {
      return await load(await fetchBootstrap(USE_M_BOOTSTRAP_FALLBACK_URL, options));
    } catch (fallbackError) {
      throw new AggregateError([primaryError, fallbackError], 'Failed to load use-m bootstrap from primary and fallback URLs', { cause: fallbackError });
    }
  }
}

export const fetchUseMCodeFromCdn = (options = {}) => loadFromMirrors(options, code => code);

const installedPin = async (name, version) => {
  try {
    // Resolve from this package, including Bun's global install tree. Some
    // packages do not export package.json, so locate it from the entry URL.
    const entry = import.meta.resolve(name);
    const segment = `/node_modules/${name}/`;
    const index = entry.lastIndexOf(segment);
    if (index < 0) return false;
    const manifest = JSON.parse(await readFile(new URL('package.json', entry.slice(0, index + segment.length)), 'utf8'));
    return manifest.name === name && manifest.version === version;
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'ENOENT' || error.code === 'MODULE_NOT_FOUND') return false;
    throw error;
  }
};

async function installedLoader() {
  const version = USE_M_BOOTSTRAP_URL.split('@')[1].split('/')[0];
  if (!(await installedPin('use-m', version))) return null;
  const { makeUse, use } = await import('use-m');
  const pins = new Map(Object.entries(USE_M_PACKAGE_VERSIONS).map(([name, pin]) => [`${name}@${pin}`, name]));
  const local = await makeUse({ specifierResolver: specifier => import.meta.resolve(pins.get(specifier)) });
  return async (specifier, ...args) => {
    const name = pins.get(specifier);
    // Keep use-m's builtin, explicit version and standalone install paths.
    if (!name || !(await installedPin(name, USE_M_PACKAGE_VERSIONS[name]))) return use(specifier, ...args);
    try {
      return await local(specifier, ...args);
    } catch (error) {
      // The retry wrapper repairs global aliases by recursively deleting
      // them. Never pass it a path inside the production dependency tree.
      throw new Error(`Cannot load installed ${specifier}`, { cause: error });
    }
  };
}

async function bootstrap(options) {
  const local = options.fetchUseMCode || options.fetcher ? null : await installedLoader();
  const rawUse =
    local ??
    (await loadFromMirrors(options, async code => {
      const loader = (await eval(code))?.use;
      if (typeof loader !== 'function') throw new Error('Invalid use-m bootstrap');
      return loader;
    }));
  return wrapUseWithSingleFlight(wrapUseWithRetry(rawUse));
}

let pending;
export async function ensureUseM(options = {}) {
  if (typeof globalThis.use !== 'undefined') {
    globalThis.use = wrapUseWithSingleFlight(wrapUseWithRetry(globalThis.use));
  } else {
    pending ??= bootstrap(options);
    try {
      globalThis.use = await pending;
    } finally {
      pending = undefined;
    }
  }
  return globalThis.use;
}
