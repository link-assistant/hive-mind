#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkDependencyRecords, collectDependencyRecords, formatFreshnessReport, freshnessEnforcement, issuesClosedBy, lockfileLagRecords } from '../src/lib/github/automation/dependency-freshness.mjs';
import { checkBundledModelCatalogues } from './lib/model-catalogue-freshness.mjs';

const run = promisify(execFile);
const npmOptions = { maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60 * 1000 };

// npm outdated exits 1 for outdated packages; other failures are fatal.
const outdatedResponse = await run('npm', ['outdated', '--json'], npmOptions).catch(error => {
  if (error.code !== 1 || error.signal || error.killed) throw error;
  return error;
});
const parseOutdated = ({ stdout, code }) => {
  let records;
  try {
    records = JSON.parse(stdout);
  } catch {
    throw new Error('Invalid npm outdated response (expected JSON)');
  }
  const invalid = !records || typeof records !== 'object' || Array.isArray(records) || (code === 1 && !Object.keys(records).length);
  if (invalid || Object.values(records).some(entry => typeof entry?.latest !== 'string' || !entry.latest.trim() || (entry.current !== undefined && typeof entry.current !== 'string'))) {
    const cause = records?.error?.code;
    throw new Error('Invalid npm outdated response' + (typeof cause === 'string' && /^E[A-Z0-9_]{1,32}$/u.test(cause) ? ' (' + cause + ')' : ''));
  }
  return records;
};
const outdated = parseOutdated(outdatedResponse);

// Refresh a copy of the lockfile without installing anything, so the check
// also works on a runner with no node_modules (`npm outdated --all` reads the
// installed tree and would see nothing there).
const refreshedLockfile = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'hive-lockfile-'));
  try {
    for (const file of ['package.json', 'package-lock.json', '.npmrc']) {
      try {
        await copyFile(file, path.join(directory, file));
      } catch (error) {
        if (file !== '.npmrc' || error.code !== 'ENOENT') throw error;
      }
    }
    await run('npm', ['update', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { ...npmOptions, cwd: directory });
    return JSON.parse(await readFile(path.join(directory, 'package-lock.json'), 'utf8'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const records = await collectDependencyRecords();
const minimumNodeByPackage = new Map(records.filter(record => record.minimumNode).map(record => [record.name, record.minimumNode]));
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
for (const [name, entry] of Object.entries(outdated)) {
  const current = entry.current || lock.packages?.[`node_modules/${name}`]?.version;
  if (!current || current !== entry.latest) records.push({ kind: 'npm', name, current: current || 'missing', policy: 'exact', location: `package-lock.json#${name}`, minimumNode: minimumNodeByPackage.get(name) });
}
// An exception may not link an issue this pull request closes (issue #4025).
const pullRequestBody = process.env.GITHUB_EVENT_PATH ? JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.body : undefined;
const result = await checkDependencyRecords(records, { closingIssues: issuesClosedBy(pullRequestBody, process.env.GITHUB_REPOSITORY) });
// Transitive lockfile entries must be at the newest version their dependents allow (`npm update`).
const lockfileLag = lockfileLagRecords(lock, await refreshedLockfile());
result.stale.push(...lockfileLag);

console.log(`Dependency freshness: ${result.current.length}/${records.length} declarations current, ${lockfileLag.length} lockfile entries behind their allowed range`);
for (const record of result.current) {
  if (record.minimumNode && record.location.startsWith('package.json#')) console.log(`NODE COMPATIBILITY ${record.location}: ${record.name} ${record.latest} supports Node ${record.minimumNode}`);
}
for (const record of result.exceptions) console.log(`EXCEPTION ${record.location}: ${record.name} ${record.current} -> ${record.latest ?? 'unknown'}: ${record.exception}`);
const resolved = [...result.current, ...result.stale, ...result.exceptions];
const latest = name => resolved.find(record => record.kind === 'npm' && record.name === name)?.latest;
const catalogues = await checkBundledModelCatalogues({ codexVersion: latest('@openai/codex'), geminiVersion: latest('@google/gemini-cli'), qwenVersion: latest('@qwen-code/qwen-code') });
console.log(`Model catalogue freshness: checked ${catalogues.checked} public sources`);
result.stale.push(...catalogues.stale);
result.errors.push(...catalogues.errors);
const report = formatFreshnessReport({ stale: result.stale, errors: result.errors, mode: freshnessEnforcement(process.env.GITHUB_EVENT_NAME) });
for (const line of report.lines) (report.exitCode ? console.error : console.log)(line);
if (report.summary && process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report.summary);
process.exitCode = report.exitCode;
