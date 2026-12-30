#!/usr/bin/env node

/**
 * CI guard: the repository root must not disagree with itself about which
 * package manager installs it.
 *
 * Usage:
 *   node scripts/check-package-manager.mjs [projectRoot]
 *
 * Exit code 0 = consistent; 1 = at least one problem, reported as a GitHub
 * Actions error annotation.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2198
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectPackageManager, LOCKFILE_AGENTS } from './lib/check-package-manager.mjs';

const projectRoot = resolve(process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..'));

const entries = readdirSync(projectRoot, { withFileTypes: true });
for (const entry of entries) {
  if ((entry.name === 'package.json' || Object.hasOwn(LOCKFILE_AGENTS, entry.name)) && !entry.isFile()) {
    throw new Error(`Expected a regular file for ${entry.name}`);
  }
}
const files = entries.map(entry => entry.name);

const source = readFileSync(join(projectRoot, 'package.json'), 'utf8');
let packageJson;
try {
  packageJson = JSON.parse(source);
} catch {
  throw new Error('Invalid JSON in package.json');
}

const report = inspectPackageManager({ files, packageJson });

console.log(`Project root:      ${JSON.stringify(projectRoot)}`);
console.log(`Declared manager:  ${report.declared ?? '<none>'}`);
console.log(`Lockfile suggests: ${report.lockfileAgent ?? '<none>'}`);

if (report.problems.length === 0) {
  console.log('\nPackage manager declaration and lockfiles agree.');
  process.exit(0);
}

console.error('');
for (const problem of report.problems) {
  const location = problem.file ? `file=${problem.file}::` : '';
  console.error(`::error ${location}${problem.message}`);
}
console.error(`\n${report.problems.length} package manager problem(s) found.`);
process.exit(1);
