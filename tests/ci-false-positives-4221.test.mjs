#!/usr/bin/env node
/**
 * @hive-mind-test-suite default
 *
 * Issue #4221: false positives, false negatives, warnings and errors on main.
 *
 * F2 - two direct README edits on main (5b5d2481e, 1f9b785da) failed lint and
 *      validate-docs; the merge right after them (2f080d060) diffed only
 *      1f9b785da..2f080d060, so the language-sync check never saw README.md
 *      and main turned green with the translations still out of date. A push
 *      whose previous head never passed now compares from the last green head
 *      and hands that range to validate-docs through `compare-base`.
 * F3 - command-stream pins cross-spawn 7.0.6 exactly (critical advisory
 *      GHSA-ghv9-86vm-4v8m); package.json overrides it to ^7.1.2.
 * F5 - the dependency freshness gate threw on the sanitizer's
 *      `^22.22.2 || ^24.15.0 || >=26.0.0` engines range.
 * F6 - the scheduled CodeQL run saved a TRAP cache key the push run of the
 *      same commit already owned, and warned "Failed to save".
 * F8 - one failed gh-upload-log attempt was logged with ❌ although the log
 *      was then preserved on the pull request branch.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4221
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveNpmLatest, satisfiesNodeRange } from '../scripts/dependency-freshness.lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = path => readFileSync(join(repoRoot, path), 'utf8');
const detector = join(repoRoot, 'scripts/detect-code-changes.mjs');

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (repoDir, filePath, content, message) => {
  const full = join(repoDir, filePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', message]);
  return git(repoDir, ['rev-parse', 'HEAD']);
};

/** green main head -> direct README edit (failed) -> code-only merge, the shape of the incident. */
const mainFixture = () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'ci-false-positives-4221-'));
  git(repoDir, ['init', '-q', '--initial-branch=main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  const green = commit(repoDir, 'README.md', '# fixture\n', 'green head');
  const failed = commit(repoDir, 'README.md', '# fixture\n\nedited on the web\n', 'direct README edit');
  const merge = commit(repoDir, 'src/limits.mjs', 'export const limit = 1;\n', 'code-only merge');
  return { repoDir, green, failed, merge };
};

/**
 * A stand-in for `GET /repos/{repo}/actions/workflows/{file}/runs`: no run of
 * the failed head succeeded, and `greenHeads` are main's successful push runs.
 */
const stubApi = async ({ testedHeads = [], greenHeads = [] }) => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const url = new URL(req.url, 'http://stub');
    const headSha = url.searchParams.get('head_sha');
    const runs = headSha ? testedHeads.filter(sha => sha === headSha) : greenHeads;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total_count: runs.length, workflow_runs: runs.map(sha => ({ head_sha: sha })) }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(done => server.close(done)) };
};

// Asynchronous: the stub API answers from this process.
const detect = (repoDir, env) =>
  new Promise((settle, fail) => {
    const merged = { ...process.env, ...env };
    delete merged.GITHUB_OUTPUT;
    for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_API_URL', 'GITHUB_REPOSITORY', 'GITHUB_WORKFLOW_REF', 'GITHUB_BASE_SHA', 'GITHUB_HEAD_SHA', 'GITHUB_EVENT_ACTION']) {
      if (!(key in env)) delete merged[key];
    }
    execFile(process.execPath, [detector], { cwd: repoDir, env: merged, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => (error ? fail(new Error(`${error.message}\n${stderr}`)) : settle(stdout)));
  });

const output = (stdout, name) => new RegExp(`^${name}=(.*)$`, 'm').exec(stdout)?.[1];

const pushEnv = (api, before, after) => ({
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF_NAME: 'main',
  GITHUB_BEFORE_SHA: before,
  GITHUB_AFTER_SHA: after,
  GITHUB_TOKEN: 'x-access-token-for-the-stub',
  GITHUB_REPOSITORY: 'link-assistant/hive-mind',
  GITHUB_WORKFLOW_REF: 'link-assistant/hive-mind/.github/workflows/release.yml@refs/heads/main',
  GITHUB_API_URL: api.url,
});

test('F2: a push after a failed head compares from the last green head', async () => {
  const { repoDir, green, failed, merge } = mainFixture();
  const api = await stubApi({ greenHeads: [green] });
  try {
    const stdout = await detect(repoDir, pushEnv(api, failed, merge));
    assert.equal(output(stdout, 'docs'), 'true', `README.md changed since the last green head:\n${stdout}`);
    assert.equal(output(stdout, 'compare-base'), green, 'validate-docs must diff from the last green head');
    assert.match(stdout, /has no successful run of this workflow; comparing from the last green head/);
    assert.ok(
      api.requests.some(url => url.includes('branch=main') && url.includes('event=push')),
      `asked for main's green push runs: ${api.requests.join(', ')}`
    );
  } finally {
    await api.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('F2: a push after a green head keeps the narrow push range', async () => {
  const { repoDir, failed, merge } = mainFixture();
  const api = await stubApi({ testedHeads: [failed] });
  try {
    const stdout = await detect(repoDir, pushEnv(api, failed, merge));
    assert.equal(output(stdout, 'docs'), 'false', `only src/ changed since the tested head:\n${stdout}`);
    assert.equal(output(stdout, 'compare-base'), failed);
  } finally {
    await api.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('F2: an unverifiable push keeps the push range instead of narrowing it', async () => {
  const { repoDir, green, merge } = mainFixture();
  const api = await stubApi({});
  try {
    const stdout = await detect(repoDir, pushEnv(api, green, merge));
    assert.equal(output(stdout, 'docs'), 'true', `README.md is inside ${green}..${merge}:\n${stdout}`);
    assert.equal(output(stdout, 'compare-base'), green);
  } finally {
    await api.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('F2: validate-docs diffs the range detect-changes verified', () => {
  const workflow = read('.github/workflows/release.yml');
  assert.match(workflow, /compare-base: \$\{\{ steps\.changes\.outputs\.compare-base \}\}/);
  assert.match(workflow, /GITHUB_BEFORE_SHA: \$\{\{ needs\.detect-changes\.outputs\.compare-base \|\| github\.event\.before \}\}/);
  const validateDocs = workflow.slice(workflow.indexOf('\n  validate-docs:'));
  assert.match(validateDocs.slice(0, validateDocs.indexOf('\n    steps:')), /needs: \[detect-changes/);
});

test('F3: the vulnerable cross-spawn pinned by command-stream is overridden', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.overrides?.['cross-spawn'], '^7.1.2');
  const lock = JSON.parse(read('package-lock.json'));
  const copies = Object.entries(lock.packages).filter(([path]) => path.endsWith('node_modules/cross-spawn'));
  assert.ok(copies.length > 0, 'cross-spawn is in the lockfile');
  for (const [path, { version }] of copies) {
    const [major, minor] = version.split('.').map(Number);
    assert.ok(major > 7 || (major === 7 && minor >= 1), `${path} ${version} is patched against GHSA-ghv9-86vm-4v8m`);
  }
});

test('F5: engines ranges with ||, caret and x-ranges are read instead of rejected', async () => {
  const range = '^22.22.2 || ^24.15.0 || >=26.0.0';
  assert.equal(satisfiesNodeRange('24.0.0', range), false);
  assert.equal(satisfiesNodeRange('24.15.0', range), true);
  assert.equal(satisfiesNodeRange('26.14.0', range), true);
  assert.equal(satisfiesNodeRange('22.22.1', range), false);
  assert.equal(satisfiesNodeRange('24.0.0', '>=18 <25'), true);
  assert.equal(satisfiesNodeRange('24.0.0', '20 - 24'), true);
  assert.equal(satisfiesNodeRange('24.0.0', '20.x || 22.x'), false);
  assert.equal(satisfiesNodeRange('0.0.4', '^0.0.3'), false);
  assert.equal(satisfiesNodeRange('1.2.9', '~1.2'), true);
  assert.equal(satisfiesNodeRange('24.0.0', 'node >= 20'), null, 'an unreadable range is not guessed');

  const release = (version, node) => ({ version, ...(node ? { engines: { node } } : {}) });
  const registry = (latest, versions) => ({ fetchImpl: async url => ({ ok: true, json: async () => (url.endsWith('/latest') ? latest : { versions }) }) });
  const latest = release('2.2.1', range);
  const sanitizer = '@link-foundation/sensitive-data-sanitizer';
  const options = registry(latest, { '1.0.0': release('1.0.0', '>=20.0.0'), '2.2.1': latest });
  assert.equal(await resolveNpmLatest(sanitizer, { minimumNode: '24.0.0' }, options), '1.0.0', 'the newest release that still runs on the Node floor');
  assert.equal(await resolveNpmLatest(sanitizer, { minimumNode: '24.15.0' }, options), '2.2.1', 'raising the floor into the range restores the latest release');
  const unreadable = release('2.2.1', 'node >= 20');
  await assert.rejects(resolveNpmLatest(sanitizer, { minimumNode: '24.0.0' }, registry(unreadable, { '2.2.1': unreadable })), /Cannot check .*@2\.2\.1 Node range/);
});

test('F6: only the first push run of a commit saves the CodeQL TRAP cache', () => {
  const workflow = read('.github/workflows/security.yml');
  assert.match(workflow, /schedule:/, 'the scheduled run that collided still exists');
  assert.match(workflow, /trap-caching: \$\{\{ github\.event_name == 'pull_request' \|\| \(github\.event_name == 'push' && github\.run_attempt == '1'\) \}\}/);
});

test('F8: a failed gh-upload-log attempt is a warning, not an error', () => {
  const source = read('src/log-upload.lib.mjs');
  assert.doesNotMatch(source, /❌ gh-upload-log failed \(\$\{label\}/);
  assert.doesNotMatch(source, /❌ gh-upload-log exited 0 but printed no log URL/);
  assert.doesNotMatch(source, /❌ Uploading the log as parts stopped/);
  assert.match(source, /⚠️ {2}gh-upload-log failed \(\$\{label\}, attempt/);
  // The final outcome, after every fallback, is still reported as an error.
  assert.match(read('src/github.lib.mjs'), /❌ gh-upload-log failed'/);
});
