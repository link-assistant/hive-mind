#!/usr/bin/env node

/**
 * Regression coverage for issue #2264: dependency freshness is enforced before
 * merge, every version surface is inventoried, and long-lived containers can
 * refresh operational CLIs while idle.
 *
 * @hive-mind-test-suite default
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENTIC_CLI_TARGETS, parseBunGlobalPackageVersion, updateAgenticClisWhenIdle } from '../src/lib/agents/cli/agentic-cli-updater.mjs';
import { assessVersionPin, checkDependencyRecords, collectDependencyRecords, imagePinRecord, parseGitHubActionPins, parseNpmPackagePins, parseUseMLiteralPins, resolveDockerHubLatest, resolveGitHubLatest, resolveNodeLatest, resolveNpmLatest } from '../src/lib/github/automation/dependency-freshness.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '..');

// Version declarations are compared with the precision they promise. A moving
// major action ref tracks patches automatically, while package ranges still
// need their lower bound moved so the lockfile cannot preserve an old release.
assert.equal(assessVersionPin({ current: '^1.2.0', latest: '1.3.0', policy: 'exact' }).current, false);
assert.equal(assessVersionPin({ current: 'v7', latest: 'v7.2.1', policy: 'major' }).current, true);
assert.equal(assessVersionPin({ current: 'v6', latest: 'v7.2.1', policy: 'major' }).current, false);
assert.equal(assessVersionPin({ current: '1.98', latest: '1.98.1', policy: 'minor' }).current, true);

{
  const release = (version, node) => ({ version, engines: { node } });
  const latest = release('2.0.0', '>=26.13.1');
  const versions = {
    '1.0.0': release('1.0.0', '>=22.13.0'),
    '2.0.0': latest,
    '2.1.0-beta.1': release('2.1.0-beta.1', '>=24.0.0'),
    '1.1.0': release('1.1.0', '>=24.0.0'),
  };
  const options = { fetchImpl: async url => ({ ok: true, json: async () => (url.endsWith('/latest') ? latest : { versions }) }) };
  const sanitizer = '@link-foundation/sensitive-data-sanitizer';
  assert.equal(await resolveNpmLatest(sanitizer, { minimumNode: '24.0.0' }, options), '1.1.0', 'the newest compatible stable release is still required');
  assert.equal(await resolveNpmLatest(sanitizer, { minimumNode: '26.13.1' }, options), '2.0.0', 'supporting a newer Node runtime restores the latest release automatically');
  assert.equal(await resolveNpmLatest(sanitizer, {}, options), '2.0.0', 'records with no Node compatibility policy still track the latest release');
  await assert.rejects(resolveNpmLatest(sanitizer, { minimumNode: '20.0.0' }, options), /no stable release/);
}

assert.equal(
  await resolveGitHubLatest(
    'owner/action',
    {},
    {
      fetchImpl: async () => ({
        ok: true,
        json: async () => [{ name: 'v8.0.0-beta.1' }, { name: 'v7.2.1' }],
      }),
    }
  ),
  'v7.2.1',
  'pre-release tags do not make stable dependency declarations stale'
);

// Issue #2395: rust-lang/rust tagged 1.99.0 before Docker Hub published any
// `rust:1.99*` image, and the gate demanded a FROM line that cannot pull. Base
// images are judged by the newest stable tag the registry actually serves.
{
  const requestedUrls = [];
  const latest = await resolveDockerHubLatest(
    'library/rust',
    {},
    {
      fetchImpl: async url => {
        requestedUrls.push(url);
        return { ok: true, json: async () => ({ results: [{ name: 'slim-trixie' }, { name: '1.98-slim-bookworm' }, { name: '1.98.1' }, { name: '1-slim' }, { name: '1.98.0' }, { name: '1.97.1' }] }) };
      },
    }
  );
  assert.equal(latest, '1.98.1', 'only stable X.Y.Z tags count, so variant and floating tags cannot win');
  assert.match(requestedUrls[0], /^https:\/\/hub\.docker\.com\/v2\/repositories\/library\/rust\/tags\?/);
  assert.equal(assessVersionPin({ current: '1.98', latest, policy: 'minor' }).current, true, 'a GitHub-only 1.99.0 tag no longer makes rust:1.98 stale');
}

// #4452. Docker Hub published Rust 1.101.0 and its Bookworm variant
// before an amd64 image existed. The CI runner could only pull 1.100.
{
  const record = imagePinRecord('rust:1.100-slim-bookworm');
  const linux = architecture => ({ os: 'linux', architecture, status: 'active', digest: 'sha256:' + 'a'.repeat(64) });
  const both = [linux('amd64'), linux('arm64')];
  const current = { name: '1.100-slim-bookworm', images: both };
  const candidate = { name: '1.101-slim-bookworm', images: [linux('arm64'), linux('386')] };
  const results = [{ name: '1.101.0', images: both }, { name: '1.100.0' }, current, candidate];
  const resolve = () => resolveDockerHubLatest('library/rust', record, { fetchImpl: async () => ({ ok: true, json: async () => ({ results }) }) });
  assert.equal(await resolve(), '1.100.0');
  candidate.images.push({ ...linux('amd64'), os: 'windows' });
  assert.equal(await resolve(), '1.100.0');
  candidate.images.push(linux('amd64'));
  assert.equal(await resolve(), '1.101.0');
  candidate.images.at(-1).digest = 'invalid';
  await assert.rejects(resolve(), /platform evidence/);
  delete candidate.images;
  await assert.rejects(resolve(), /platform evidence/);
}

await assert.rejects(resolveDockerHubLatest('library/empty', {}, { fetchImpl: async () => ({ ok: true, json: async () => ({ results: [{ name: 'latest' }] }) }) }), /no semantic tags/, 'a registry answer without versions is an error, never a pass');

// Node 26.13.0 was advertised in GitHub and the distribution index while its
// checksum manifest still returned 404. NVM refuses that release, so require
// published checksums for both Linux architectures used by our images.
{
  const index = [{ version: 'v27.0.0-rc.1' }, { version: 'v26.13.0' }, { version: 'v26.12.1' }];
  const checksums = version => ['x64', 'arm64'].map(arch => `${'a'.repeat(64)}  node-${version}-linux-${arch}.tar.xz`).join('\n');
  for (const unpublished of ['missing-manifest', 'missing-arm64', 'invalid-checksum']) {
    const requested = [];
    const latest = await resolveNodeLatest(
      'nodejs/node',
      {},
      {
        fetchImpl: async url => {
          requested.push(url);
          if (url.endsWith('/index.json')) return { ok: true, json: async () => index };
          if (url.includes('/v26.13.0/')) {
            return unpublished === 'missing-manifest' ? { ok: false, status: 404 } : { ok: true, text: async () => (unpublished === 'invalid-checksum' ? checksums('v26.13.0').replace(/^a{64}/gm, 'z'.repeat(64)) : checksums('v26.13.0').split('\n')[0]) };
          }
          return { ok: true, text: async () => checksums('v26.12.1') };
        },
      }
    );
    assert.equal(latest, 'v26.12.1', `${unpublished} cannot force an uninstallable Node pin`);
    assert.equal(
      requested.some(url => url.includes('27.0.0')),
      false,
      'prereleases are ignored'
    );
    assert.equal(
      requested.every(url => url.startsWith('https://nodejs.org/dist/')),
      true,
      'the installer distribution is authoritative'
    );
  }
  assert.equal(await resolveNodeLatest('nodejs/node', {}, { fetchImpl: async url => (url.endsWith('/index.json') ? { ok: true, json: async () => index } : { ok: true, text: async () => checksums('v26.13.0') }) }), 'v26.13.0', 'the newly published release wins once its checksums exist');
  await assert.rejects(resolveNodeLatest('nodejs/node', {}, { fetchImpl: async url => (url.endsWith('/index.json') ? { ok: true, json: async () => index } : { ok: false, status: 503 }) }), /503/, 'service errors fail closed rather than silently choosing an old version');
  await assert.rejects(resolveNodeLatest('nodejs/node', {}, { fetchImpl: async url => (url.endsWith('/index.json') ? { ok: true, json: async () => index } : { ok: false, status: 404 }) }), /no installable stable release/i, 'missing distributions never pass without a verified release');
  let manifestRequests = 0;
  await assert.rejects(
    resolveNodeLatest(
      'nodejs/node',
      {},
      {
        fetchImpl: async url => {
          if (url.endsWith('/index.json')) return { ok: true, json: async () => Array.from({ length: 11 }, (_, patch) => ({ version: `v26.0.${patch}` })) };
          manifestRequests++;
          return { ok: false, status: 404 };
        },
      }
    ),
    /no installable stable release/i
  );
  assert.equal(manifestRequests, 10, 'unavailable manifests cannot trigger an unbounded release-history scan');
}

assert.deepEqual(
  parseGitHubActionPins('steps:\n  - uses: actions/checkout@v7\n  - uses: zizmorcore/zizmor-action@v0.6.2\n  - uses: ./local-action\n', 'fixture.yml').map(record => [record.name, record.current, record.policy]),
  [
    ['actions/checkout', 'v7', 'major'],
    ['zizmorcore/zizmor-action', 'v0.6.2', 'exact'],
  ]
);

assert.deepEqual(
  parseNpmPackagePins('RUN bun install -g @link-assistant/agent@0.26.3 gh-upload-log@0.8.2\n', 'Dockerfile').map(record => [record.name, record.current]),
  [
    ['@link-assistant/agent', '0.26.3'],
    ['gh-upload-log', '0.8.2'],
  ]
);

// A version literal handed to use-m outside USE_M_PACKAGE_VERSIONS is still a
// pin: claude-runtime.mjs loaded yargs@17.7.2 while src/ was on 18.x.
assert.deepEqual(
  parseUseMLiteralPins("const y = await use('yargs@17.7.2');\nconst { hideBin } = await use(\"yargs@17.7.2/helpers\");\nconst z = await use('zx');\n", 'claude-runtime.mjs').map(record => [record.name, record.current, record.location]),
  [
    ['yargs', '17.7.2', 'claude-runtime.mjs:1'],
    ['yargs', '17.7.2', 'claude-runtime.mjs:2'],
  ]
);

{
  const result = await checkDependencyRecords(
    [
      { kind: 'npm', name: 'current-package', current: '^2.1.0', policy: 'exact', location: 'package.json' },
      { kind: 'npm', name: 'stale-package', current: '1.0.0', policy: 'exact', location: 'Dockerfile' },
      { kind: 'github', name: 'owner/action', current: 'v3', policy: 'major', location: 'workflow.yml' },
      { kind: 'docker', name: 'library/rust', current: '1.98', policy: 'minor', location: 'Dockerfile' },
      { kind: 'node', name: 'nodejs/node', current: '26.12.1', policy: 'exact', location: 'Dockerfile:10' },
    ],
    {
      resolveNpmLatest: async name => ({ 'current-package': '2.1.0', 'stale-package': '1.2.0' })[name],
      resolveGitHubLatest: async () => 'v3.4.5',
      resolveDockerHubLatest: async () => '1.98.1',
      resolveNodeLatest: async () => 'v26.12.1',
    }
  );

  assert.deepEqual(
    result.stale.map(record => record.name),
    ['stale-package']
  );
  assert.equal(result.current.length, 4);
  assert.deepEqual(result.errors, []);
}

const repositoryRecords = await collectDependencyRecords({ root: repositoryRoot });
const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
assert.equal(repositoryRecords.find(record => record.name === '@link-foundation/sensitive-data-sanitizer' && record.location === 'package.json#dependencies')?.minimumNode, manifest.engines.node.replace(/^>=\s*/, ''));
assert.equal(
  repositoryRecords.some(record => record.kind === 'npm' && record.name === '@sentry/node'),
  true,
  'package.json dependencies are checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'npm' && record.name === 'command-stream'),
  true,
  'runtime use-m pins are checked'
);
assert.equal(
  repositoryRecords.some(record => record.location.startsWith('experiments/') || record.location.startsWith('tests/')),
  false,
  'experiments and tests pin historical versions on purpose and are not scanned'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'github' && record.name === 'actions/checkout'),
  true,
  'workflow actions are checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'github' && record.name === 'helm/helm'),
  true,
  'tool versions embedded in workflows are checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'github' && record.name === 'link-foundation/box'),
  true,
  'container base releases are checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'docker' && record.name === 'library/rust' && record.policy === 'minor'),
  true,
  'the Rust builder image is checked against Docker Hub, the registry it is pulled from'
);
assert.equal(
  repositoryRecords.some(record => record.name === 'rust-lang/rust'),
  false,
  'GitHub toolchain tags never gate the builder image'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'crate' && record.name === 'formal-ai' && /^\d+\.\d+\.\d+$/.test(record.current)),
  true,
  'embedded Formal AI builds are checked against crates.io, the registry cargo installs from'
);
assert.equal(
  repositoryRecords.some(record => record.name === 'link-assistant/formal-ai'),
  false,
  'Formal AI GitHub tags never gate the cargo install pin'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'github' && record.name === 'oven-sh/bun'),
  true,
  'embedded Bun builds are checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'node' && record.name === 'nodejs/node'),
  true,
  'the latest installable stable Node distribution is checked'
);
assert.equal(
  repositoryRecords.some(record => record.kind === 'npm' && record.name === 'use-m'),
  true,
  'the runtime loader bootstrap is checked'
);

// Dependabot updates each supported ecosystem independently. The custom gate
// covers the declarations Dependabot cannot update.
const dependabot = fs.readFileSync(path.join(repositoryRoot, '.github', 'dependabot.yml'), 'utf8');
for (const ecosystem of ['npm', 'github-actions', 'docker', 'helm']) {
  assert.match(dependabot, new RegExp(`package-ecosystem: ["']?${ecosystem}["']?`), `${ecosystem} updates must be configured`);
}
// Issue #4055: every compose service builds a local Dockerfile (whose base
// images the docker ecosystem updates), so a docker-compose entry matched no
// dependency and each daily job warned "there are groups where no dependencies
// match". Configure it exactly when a service pulls a registry image.
const composeRegistryImages = ['docker-compose.yml', 'coolify/docker-compose.yml'].flatMap(file =>
  fs
    .readFileSync(path.join(repositoryRoot, file), 'utf8')
    .split(/^ {2}(?=[\w.-]+:\s*$)/m)
    .slice(1)
    .filter(service => /^ {4}image:/m.test(service) && !/^ {4}build:/m.test(service))
    .map(service => `${file}: ${service.split(':')[0]}`)
);
assert.equal(/package-ecosystem: ["']?docker-compose/.test(dependabot), composeRegistryImages.length > 0, `docker-compose updates are configured exactly when a compose service pulls a registry image (${composeRegistryImages.join(', ') || 'none'})`);
assert.doesNotMatch(dependabot, /multi-ecosystem-group[s]?:/);
const updates = dependabot.split(/^ {2}- package-ecosystem: /m).slice(1);
for (const update of updates) {
  const name = update.split(/\r?\n/, 1)[0];
  assert.match(update, /interval: daily/, `${name} must check daily`);
  assert.match(update, new RegExp(`groups:\\s*\n {6}${name}-dependencies:`), `${name} needs an independent update group`);
}
assert.equal((dependabot.match(/cooldown:\s*\n\s*exclude: \['\*'\]/g) ?? []).length, (dependabot.match(/package-ecosystem:/g) ?? []).length, "each ecosystem opts out of GitHub's default three-day delay so its update PR agrees with the immediate freshness gate");

const releaseWorkflow = fs.readFileSync(path.join(repositoryRoot, '.github', 'workflows', 'release.yml'), 'utf8');
assert.match(releaseWorkflow, /node scripts\/check-dependency-freshness\.mjs/);
assert.match(releaseWorkflow, /detect-changes:[\s\S]*node scripts\/detect-code-changes\.mjs[\s\S]*if: steps\.changes\.outputs\.run-checks == 'true'[\s\S]*node scripts\/check-dependency-freshness\.mjs/, 'change detection gates the initial freshness check');
assert.match(releaseWorkflow, /Recheck dependency and model freshness[^\n]*\n[^\n]*needs\.detect-changes\.outputs\.run-checks == 'true'/, 'the terminal freshness check uses the same gate');
assert.match(releaseWorkflow, /pipeline-status:[\s\S]*needs:[\s\S]*- detect-changes/, 'the terminal status gate observes freshness failures');

// Build-time `@latest` is not enough for a container that can live for months:
// maintenance must refresh operational utilities with the same idle lock used
// for agent CLIs.
const targetPackages = AGENTIC_CLI_TARGETS.map(target => target.package);
for (const packageName of ['@link-assistant/claude-profiles', 'gh-setup-git-identity', 'gh-pull-all', 'gh-load-issue', 'gh-load-pull-request', 'gh-upload-log']) {
  assert.equal(targetPackages.includes(packageName), true, `${packageName} must be refreshed in a running container`);
}

{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-dependency-refresh-'));
  const env = { HIVE_MIND_STATE_DIR: stateDir, HIVE_MIND_AGENTIC_CLI_UPDATE_ONLY: 'gh-upload-log' };
  let installed = '0.1.0';
  const commands = [];
  const run = async (command, args) => {
    commands.push([command, ...args].join(' '));
    if (command === 'gh-upload-log' && args[0] === '--version') return { stdout: `gh-upload-log ${installed}\n` };
    if (command === 'npm') return { stdout: '0.9.1\n' };
    if (command === 'bun') {
      installed = '0.9.1';
      return { stdout: 'installed' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };

  const result = await updateAgenticClisWhenIdle({ env, run, force: true, getActiveTasksImpl: async () => [] });
  assert.deepEqual(result.updated, [{ id: 'gh-upload-log', from: '0.1.0', to: '0.9.1' }]);
  assert.equal(commands.includes('bun install -g gh-upload-log@0.9.1'), true);
  fs.rmSync(stateDir, { recursive: true, force: true });
}

assert.equal(parseBunGlobalPackageVersion('/home/box/.bun/install/global node_modules\n├── @link-assistant/claude-profiles@1.2.3\n└── gh-load-issue@0.3.2\n', 'gh-load-issue'), '0.3.2', 'Bun global metadata identifies an operational CLI even when its executable is broken');

{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-broken-cli-refresh-'));
  const env = { HIVE_MIND_STATE_DIR: stateDir, HIVE_MIND_AGENTIC_CLI_UPDATE_ONLY: 'gh-load-issue' };
  let installed = '0.3.2';
  const commands = [];
  const run = async (command, args) => {
    commands.push([command, ...args].join(' '));
    if (command === 'gh-load-issue') throw new Error('/bin/sh: import: not found');
    if (command === 'bun' && args.join(' ') === 'pm ls -g') return { stdout: `└── gh-load-issue@${installed}\n` };
    if (command === 'npm') return { stdout: '0.3.3\n' };
    if (command === 'bun' && args[0] === 'install') {
      installed = '0.3.3';
      return { stdout: 'installed' };
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };

  const result = await updateAgenticClisWhenIdle({ env, run, force: true, getActiveTasksImpl: async () => [] });
  assert.deepEqual(result.updated, [{ id: 'gh-load-issue', from: '0.3.2', to: '0.3.3' }]);
  assert.equal(commands.includes('bun pm ls -g'), true, 'a failed --version probe falls back to Bun package metadata');
  assert.equal(commands.includes('bun install -g gh-load-issue@0.3.3'), true);
  fs.rmSync(stateDir, { recursive: true, force: true });
}

console.log('PASS: issue #2264 dependency freshness gate and idle operational CLI refresh');
