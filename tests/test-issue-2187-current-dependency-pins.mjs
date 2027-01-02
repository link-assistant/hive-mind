#!/usr/bin/env node
// @hive-mind-test-suite default,pr-essential

/**
 * Issue #2187 follow-up: once box#119 repaired multi-architecture publishing,
 * refresh Hive Mind's reproducible image and runtime dependency pins together.
 *
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/2187
 * @see https://github.com/link-foundation/box/issues/119
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairStartVersions } from '../src/hive-manager/task/lib/record-repair.mjs';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const expected = {
  agent: '0.34.1',
  box: '2.10.7',
  bun: '1.5.0',
  copilot: '1.0.129',
  eslint: '10.17.0',
  formalAi: '0.359.13',
  jscpd: '5.5.0',
  jscpdThreshold: 12,
  lintStaged: '17.7.1',
  node: '26.15.1',
  opencode: '2.7.0',
  prettier: '3.10.3',
  qwenCode: '0.36.0',
  sentry: '11.30.0',
  sentryProfiler: '2.5.0',
  startCommand: '1.3.0',
  useM: '8.20.0',
};

assert.ok(repairStartVersions.includes(expected.startCommand), `Recorded-resume repair must support the image's start-command ${expected.startCommand}`);

const regularDockerfiles = ['Dockerfile', 'coolify/Dockerfile'];
for (const file of regularDockerfiles) {
  const source = read(file);
  assert.match(source, new RegExp(`^ARG HIVE_MIND_BOX_IMAGE=ghcr\\.io/link-foundation/box:${escapeRegExp(expected.box)}$`, 'm'), `${file} should pin Box ${expected.box}`);
  assert.match(source, new RegExp(`^ARG FORMAL_AI_VERSION=${escapeRegExp(expected.formalAi)}$`, 'm'), `${file} should pin Formal AI ${expected.formalAi}`);
  assert.match(source, new RegExp(`^ARG HIVE_MIND_NODE_VERSION=${escapeRegExp(expected.node)}$`, 'm'), `${file} should pin current Node.js ${expected.node}`);
  assert.match(source, new RegExp(`^ARG HIVE_MIND_BUN_VERSION=${escapeRegExp(expected.bun)}$`, 'm'), `${file} should pin current Bun ${expected.bun}`);
}

const dindDockerfile = read('Dockerfile.dind');
assert.match(dindDockerfile, new RegExp(`^ARG HIVE_MIND_BOX_IMAGE=ghcr\\.io/link-foundation/box-dind:${escapeRegExp(expected.box)}$`, 'm'), `Dockerfile.dind should pin Box ${expected.box}`);
assert.match(dindDockerfile, new RegExp(`^ARG FORMAL_AI_VERSION=${escapeRegExp(expected.formalAi)}$`, 'm'), `Dockerfile.dind should pin Formal AI ${expected.formalAi}`);
assert.match(dindDockerfile, new RegExp(`^ARG HIVE_MIND_NODE_VERSION=${escapeRegExp(expected.node)}$`, 'm'), `Dockerfile.dind should pin current Node.js ${expected.node}`);
assert.match(dindDockerfile, new RegExp(`^ARG HIVE_MIND_BUN_VERSION=${escapeRegExp(expected.bun)}$`, 'm'), `Dockerfile.dind should pin current Bun ${expected.bun}`);

test('all agent images use the same reviewed CLI versions', () => {
  for (const file of [...regularDockerfiles, 'Dockerfile.dind']) {
    const source = read(file);
    assert.match(source, new RegExp(`^ARG COPILOT_CLI_VERSION=${escapeRegExp(expected.copilot)}$`, 'm'), `${file} should pin Copilot ${expected.copilot}`);
    assert.match(source, new RegExp(`^ARG OPENCODE_VERSION=${escapeRegExp(expected.opencode)}$`, 'm'), `${file} should pin OpenCode ${expected.opencode}`);
    assert.match(source, new RegExp(`^ARG QWEN_CODE_VERSION=${escapeRegExp(expected.qwenCode)}$`, 'm'), `${file} should pin Qwen Code ${expected.qwenCode}`);
  }
  const inventory = JSON.parse(read('docs/case-studies/issue-4461/dependency-sources.json'));
  assert.ok(inventory['npm:@qwen-code/qwen-code'].slice(1).includes(expected.qwenCode));
});

const formalAiDockerfile = read('Dockerfile.formal-ai');
assert.match(formalAiDockerfile, new RegExp(`^ARG FORMAL_AI_VERSION=${escapeRegExp(expected.formalAi)}$`, 'm'), `Dockerfile.formal-ai should pin Formal AI ${expected.formalAi}`);

for (const file of [...regularDockerfiles, 'Dockerfile.dind', 'Dockerfile.e2e']) {
  const source = read(file);
  assert.match(source, new RegExp(`^ARG AGENT_CLI_VERSION=${escapeRegExp(expected.agent)}$`, 'm'), `${file} should pin Agent ${expected.agent}`);
  assert.match(source, new RegExp(`^ARG START_COMMAND_VERSION=${escapeRegExp(expected.startCommand)}$`, 'm'), `${file} should pin start-command ${expected.startCommand}`);
  assert.ok(source.includes('"@link-assistant/agent@${AGENT_CLI_VERSION}"'));
  assert.ok(source.includes('"start-command@${START_COMMAND_VERSION}"'));
}

const runtime = read('src/verify-agent-runtime.mjs');
for (const [name, version] of Object.entries({ AGENT_CLI: expected.agent, OPENCODE: expected.opencode, QWEN_CODE: expected.qwenCode })) {
  assert.ok(runtime.includes(`env.HIVE_MIND_${name}_VERSION ?? '${version}'`), `Runtime fallback for ${name} must match image pin ${version}`);
}

const formalAiVersionSource = read('src/lib/formal-ai/version.mjs');
assert.match(formalAiVersionSource, new RegExp(`FORMAL_AI_BOOTSTRAP_VERSION = '${escapeRegExp(expected.formalAi)}'`), 'the Formal AI runtime and image pins should match');

const useMSource = read('src/lib/runtime/modules/use-m-bootstrap.mjs');
assert.match(useMSource, new RegExp(`unpkg\\.com/use-m@${escapeRegExp(expected.useM)}/use\\.js`), `the primary use-m bootstrap should pin ${expected.useM}`);
assert.match(useMSource, new RegExp(`jsdelivr\\.net/npm/use-m@${escapeRegExp(expected.useM)}/use\\.js`), `the fallback use-m bootstrap should pin ${expected.useM}`);

const packageJson = JSON.parse(read('package.json'));
assert.equal(packageJson.devDependencies.eslint, `^${expected.eslint}`);
assert.equal(packageJson.devDependencies.jscpd, `^${expected.jscpd}`);
assert.equal(packageJson.devDependencies['lint-staged'], `^${expected.lintStaged}`);
assert.equal(packageJson.devDependencies.prettier, `^${expected.prettier}`);
assert.equal(packageJson.dependencies['@sentry/node'], `^${expected.sentry}`);
assert.equal(packageJson.dependencies['@sentry/profiling-node'], `^${expected.sentry}`);
assert.equal(packageJson.allowScripts[`@sentry/node-cpu-profiler@${expected.sentryProfiler}`], true);

// jscpd 5.3.2 made clone ranges inclusive, adding one counted line for each
// existing clone without changing the clone set. Twelve percent preserves the
// enforcement margin of the former 11% threshold under the corrected metric.
const jscpdConfig = JSON.parse(read('.jscpd.json'));
assert.equal(jscpdConfig.threshold, expected.jscpdThreshold);

const packageLock = JSON.parse(read('package-lock.json'));
assert.equal(packageLock.packages['node_modules/eslint']?.version, expected.eslint);
assert.equal(packageLock.packages['node_modules/jscpd']?.version, expected.jscpd);
assert.equal(packageLock.packages['node_modules/lint-staged']?.version, expected.lintStaged);
assert.equal(packageLock.packages['node_modules/prettier']?.version, expected.prettier);
assert.equal(packageLock.packages['node_modules/@sentry/node']?.version, expected.sentry);
assert.equal(packageLock.packages['node_modules/@sentry/profiling-node']?.version, expected.sentry);
assert.equal(packageLock.packages['node_modules/@sentry/node-cpu-profiler']?.version, expected.sentryProfiler);

console.log('Issue #2187 current dependency pin checks passed');
