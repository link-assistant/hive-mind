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
 * F3 - command-stream used to pin cross-spawn 7.0.6 (critical advisory
 *      GHSA-ghv9-86vm-4v8m). Every locked copy must be patched, and
 *      command-stream must be able to load with the resolved dependency.
 * F5 - the dependency freshness gate threw on the sanitizer's
 *      `^22.22.2 || ^24.15.0 || >=26.0.0` engines range.
 * F6 - the scheduled CodeQL run saved a TRAP cache key the push run of the
 *      same commit already owned, and warned "Failed to save".
 * F7 - actions/download-artifact@v8 extracts through unzip-stream, which
 *      printed DEP0005 "Buffer() is deprecated" on every download. Every
 *      download now goes through .github/actions/download-artifact, which keeps
 *      the digest check and extracts with scripts/extract-artifacts.py.
 * F11 - the npm-audit job audited only the root lockfile while experiment
 *      workflows `npm ci` three more; the templates audit every lockfile.
 * F8 - one failed gh-upload-log attempt was logged with ❌ although the log
 *      was then preserved on the pull request branch.
 * F12 - the language-sync check rejected translations catching up with an
 *      English edit that was already on the base.
 * F13 - zizmor's self-repository audit on the new download-artifact call sites.
 * F14 - with an installation token gh-upload-log can never succeed (no gists,
 *      no GET /user), yet every Formal AI draft ran it and logged its ❌ and
 *      stack trace before the branch fallback kept the log.
 * F15 - every tracked comment echoed GitHub's full JSON reply into the log, and
 *      50 read-only `gh` probes echoed their raw answers the same way.
 * F16 - --auto-accept-invite reported "No pending invitation found" after both
 *      of its lookups had failed (installation token: 403 on /user/...).
 * F17 - every Formal AI draft warned "Could not determine token scopes": an
 *      installation token (or a fine-grained PAT) has permissions, not OAuth
 *      scopes, so gh prints no "Token scopes" line.
 * F18 - 19 tests parked under `needs-triage` (#1758) never ran in CI; any
 *      suite other than default and github-integration hides a test the same way.
 * F19 - hive/require-exec-timeout read `$(QUIET_PROBE)` as unknown options, so
 *      35 unbounded gh/git calls were never reported (rule cases live in
 *      tests/require-exec-timeout-dollar-3278.test.mjs).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4221
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveNpmLatest, satisfiesNodeRange } from '../src/lib/github/automation/dependency-freshness.mjs';
import { isInstallationToken } from '../src/lib/github/repositories/write-access.mjs';
import { uploadLogWithGhUploadLog } from '../src/lib/github/logs/log-upload.mjs';
import { postTrackedComment } from '../src/lib/github/comments/tool-comments.mjs';
import { autoAcceptInviteForRepo } from '../src/lib/github/repositories/accept-invite.mjs';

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
const stubApi = async ({ testedHeads = [], greenHeads = [], event = 'push' }) => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const url = new URL(req.url, 'http://stub');
    const headSha = url.searchParams.get('head_sha');
    const runs = headSha ? testedHeads.filter(sha => sha === headSha) : greenHeads;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total_count: runs.length, workflow_runs: runs.map((sha, i) => ({ id: i + 1, head_sha: sha, head_branch: 'main', event: headSha ? event : 'push', status: 'completed', conclusion: 'success' })) }));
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

test('a manual checks-only run cannot stand in for a green push on main', async () => {
  const { repoDir, green, failed, merge } = mainFixture();
  const api = await stubApi({ testedHeads: [failed], greenHeads: [green], event: 'workflow_dispatch' });
  try {
    const stdout = await detect(repoDir, pushEnv(api, failed, merge));
    assert.equal(output(stdout, 'compare-base'), green);
    assert.equal(output(stdout, 'docs'), 'true');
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

test('F3: cross-spawn is patched and command-stream can load', async () => {
  const lock = JSON.parse(read('package-lock.json'));
  const copies = Object.entries(lock.packages).filter(([path]) => path.endsWith('node_modules/cross-spawn'));
  assert.ok(copies.length > 0, 'cross-spawn is in the lockfile');
  for (const [path, { version }] of copies) {
    const [major, minor, patch] = version.split('.').map(Number);
    assert.ok(major > 7 || (major === 7 && (minor > 1 || (minor === 1 && patch >= 2))), `${path} ${version} is patched against GHSA-ghv9-86vm-4v8m`);
  }
  const { $ } = await import('command-stream');
  assert.equal(typeof $, 'function');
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

const workflowFiles = () => [...readdirSync(join(repoRoot, '.github/workflows')).map(file => `.github/workflows/${file}`), ...readdirSync(join(repoRoot, '.github/actions')).map(dir => `.github/actions/${dir}/action.yml`)].filter(file => /\.ya?ml$/.test(file) && existsSync(join(repoRoot, file)));

test('F7: no workflow extracts artifacts with the deprecated v8 extractor', () => {
  const wrapper = '.github/actions/download-artifact/action.yml';
  const direct = workflowFiles().filter(file => file !== wrapper && /uses: actions\/download-artifact@/.test(read(file)));
  assert.deepEqual(direct, [], 'download through ./.github/actions/download-artifact');
  const action = read(wrapper);
  assert.match(action, /uses: actions\/download-artifact@v8/);
  assert.match(action, /skip-decompress: true/);
  assert.match(action, /digest-mismatch: error/);
  assert.match(action, /merge-multiple: false/, 'raw ZIPs keep one directory per artifact');
  assert.match(action, /NODE_OPTIONS: --throw-deprecation/, 'a new deprecation fails instead of printing a warning');
  assert.match(action, /scripts\/extract-artifacts\.py/);
});

/** Writes `{ 'raw/a/a.zip': { member: content } }` ZIPs with Python's zipfile. */
const zips = (root, archives) => execFileSync('python3', ['-I', '-c', 'import json, sys, zipfile\nfor path, members in json.loads(sys.argv[2]).items():\n    with zipfile.ZipFile(sys.argv[1] + "/" + path, "w") as z:\n        [z.writestr(name, data) for name, data in members.items()]', root, JSON.stringify(archives)]);
const extract = (raw, destination, ...args) => execFileSync('python3', ['-I', join(repoRoot, 'scripts/extract-artifacts.py'), raw, destination, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const files = dir =>
  execFileSync('find', [dir, '-type', 'f'], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map(file => file.slice(dir.length + 1))
    .sort();

for (const [kind, members, expected] of [
  ['empty', { 'folder/': '' }, /no files/i],
  ['conflicting', { first: 'ok', folder: 'a', 'folder/second': 'b' }, /Duplicate artifact destination/],
  ['corrupt', { first: 'ok', second: 'corrupt-me' }, /CRC/],
]) {
  test('F7: reject ' + kind + ' downloads without leaving partial evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'artifact-failure-'));
    try {
      const destination = join(root, 'out');
      mkdirSync(destination);
      writeFileSync(join(destination, 'prior'), 'keep');
      mkdirSync(join(root, 'raw'));
      zips(root, { 'raw/probe.zip': members });
      if (kind === 'corrupt') {
        const path = join(root, 'raw/probe.zip');
        const data = readFileSync(path);
        const offset = data.indexOf('corrupt-me');
        assert.ok(offset > 0);
        data[offset] ^= 1;
        writeFileSync(path, data);
      }
      assert.throws(() => extract(join(root, 'raw'), destination), expected);
      assert.deepEqual(files(destination), ['prior']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('F7: the extractor keeps the v8 layout and refuses unsafe archives', () => {
  const root = mkdtempSync(join(tmpdir(), 'extract-artifacts-4221-'));
  try {
    mkdirSync(join(root, 'raw/hive-mind-digests-amd64'), { recursive: true });
    mkdirSync(join(root, 'raw/hive-mind-digests-arm64'), { recursive: true });
    zips(root, { 'raw/hive-mind-digests-amd64/a.zip': { abc: '' }, 'raw/hive-mind-digests-arm64/b.zip': { def: '', 'nested/x.txt': 'x' } });
    extract(join(root, 'raw'), join(root, 'merged'), '--merge-multiple');
    assert.deepEqual(files(join(root, 'merged')), ['abc', 'def', 'nested/x.txt'], 'merge-multiple: digests share one directory');
    extract(join(root, 'raw'), join(root, 'split'));
    assert.deepEqual(files(join(root, 'split')), ['hive-mind-digests-amd64/abc', 'hive-mind-digests-arm64/def', 'hive-mind-digests-arm64/nested/x.txt']);

    // A single matched artifact is saved directly in the raw directory.
    mkdirSync(join(root, 'single'));
    zips(root, { 'single/native-codex-npm-package.zip': { 'package.tgz': 'tgz' } });
    extract(join(root, 'single'), join(root, 'package'));
    assert.deepEqual(files(join(root, 'package')), ['package.tgz']);

    mkdirSync(join(root, 'evil'));
    zips(root, { 'evil/evil.zip': { '../escape': 'x' } });
    assert.throws(() => extract(join(root, 'evil'), join(root, 'evil-out')), /Unsafe artifact member/);
    assert.equal(existsSync(join(root, 'escape')), false);

    mkdirSync(join(root, 'clash/one'), { recursive: true });
    mkdirSync(join(root, 'clash/two'), { recursive: true });
    zips(root, { 'clash/one/1.zip': { same: '1' }, 'clash/two/2.zip': { same: '2' } });
    assert.throws(() => extract(join(root, 'clash'), join(root, 'clash-out'), '--merge-multiple'), /Duplicate artifact destination/);
    assert.equal(existsSync(join(root, 'clash-out/same')), false, 'nothing is written before every member is checked');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F11: npm-audit covers every committed npm lockfile', () => {
  const workflow = read('.github/workflows/security.yml');
  const job = workflow.slice(workflow.indexOf('\n  npm-audit:'), workflow.indexOf('\n  pipeline-status:'));
  assert.match(job, /npm audit --package-lock-only --audit-level=high --json > npm-audit\.json/, 'the root lockfile keeps its exceptions');
  const pathspec = /git ls-files -z -- '([^']+)' ':!:docs\/\*\*'/.exec(job)?.[1];
  assert.ok(pathspec, 'the nested lockfiles are discovered, not listed by hand');
  const audited = git(repoRoot, ['ls-files', '--', pathspec, ':!:docs/**']).split('\n');
  const used = [
    ...new Set(
      [
        ...readdirSync(join(repoRoot, '.github/workflows'))
          .map(file => read(`.github/workflows/${file}`))
          .join('\n')
          .matchAll(/(?:\bnpm|\bnode scripts\/npm-install-with-retry\.mjs) ci --prefix (\S+)/g),
      ].map(match => `${match[1]}/package-lock.json`)
    ),
  ];
  assert.ok(used.length > 0, 'at least one workflow installs a nested npm lockfile');
  for (const lockfile of used) assert.ok(audited.includes(lockfile), `${lockfile} is installed by a workflow and must be audited`);
  assert.match(job, /check-npm-audit\.mjs "\$RUNNER_TEMP\/npm-audit\.json" "\$RUNNER_TEMP\/no-npm-audit-exceptions\.json"/);
});

test('F8: a failed gh-upload-log attempt is a warning, not an error', () => {
  const source = read('src/lib/github/logs/log-upload.mjs');
  assert.doesNotMatch(source, /❌ gh-upload-log failed \(\$\{label\}/);
  assert.doesNotMatch(source, /❌ gh-upload-log exited 0 but printed no log URL/);
  assert.doesNotMatch(source, /❌ Uploading the log as parts stopped/);
  assert.match(source, /⚠️ {2}gh-upload-log failed \(\$\{label\}, attempt/);
  // The final outcome, after every fallback, is still reported as an error.
  assert.match(read('src/lib/github/index.mjs'), /❌ gh-upload-log failed'/);
});

/** Four README siblings at `initial`, then `steps` of [file, content] commits; returns every head. */
const readmeFixture = (...steps) => {
  const repoDir = mkdtempSync(join(tmpdir(), 'ci-false-positives-4221-sync-'));
  git(repoDir, ['init', '-q', '--initial-branch=main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  for (const suffix of ['', '.zh', '.hi', '.ru']) writeFileSync(join(repoDir, `README${suffix}.md`), `# fixture${suffix}\n\nv1\n`);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', 'initial']);
  const heads = [git(repoDir, ['rev-parse', 'HEAD'])];
  for (const [file, content] of steps) heads.push(commit(repoDir, file, content, `edit ${file}`));
  return { repoDir, heads };
};

const languageSync = (repoDir, base, head) => {
  const env = { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_SHA: base, GITHUB_HEAD_SHA: head };
  delete env.DOCS_LANGUAGE_SYNC_CHANGED_FILES;
  try {
    return { status: 0, stdout: execFileSync('node', [join(repoRoot, 'tests/test-docs-language-sync.mjs')], { cwd: repoDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    return { status: error.status, stdout: `${error.stdout}` };
  }
};

test('F12: translations that catch up with an English edit already on the base pass the language-sync check', () => {
  // main: README.md edited on the web (base); the PR then updates only the three translations.
  const { repoDir, heads } = readmeFixture(['README.md', '# fixture\n\nv2\n'], ['README.zh.md', '# fixture.zh\n\nv2\n'], ['README.hi.md', '# fixture.hi\n\nv2\n'], ['README.ru.md', '# fixture.ru\n\nv2\n']);
  try {
    const result = languageSync(repoDir, heads[1], heads[4]);
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /README\.zh\.md, README\.hi\.md, README\.ru\.md catch up with README\.md, which changed at the base after them/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('F12: a translation-only content change with no English edit ahead still fails the language-sync check', () => {
  const { repoDir, heads } = readmeFixture(['README.zh.md', '# fixture.zh\n\nv2\n']);
  try {
    const result = languageSync(repoDir, heads[0], heads[1]);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stdout, /README changed only README\.zh\.md; also update README\.md, README\.hi\.md, README\.ru\.md/);
    assert.doesNotMatch(result.stdout, /catch up with/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('zizmor ignores self-repository only where the local download-artifact action is referenced', () => {
  const config = read('.github/zizmor.yml');
  const ignored = /self-repository:\n\s+ignore:\n((?:\s+- .+\n)+)/.exec(config)[1];
  assert.doesNotMatch(ignored, /custom-codex-build|action\.yml:6/);
});

test('F14: an installation token publishes the log on the branch without running gh-upload-log', async () => {
  assert.equal(isInstallationToken('ghs_example'), true);
  assert.equal(isInstallationToken('ghp_example'), false);
  assert.equal(isInstallationToken('github_pat_example'), false);
  assert.equal(isInstallationToken(''), false);
  const dir = mkdtempSync(join(tmpdir(), 'ci-false-positives-4221-upload-'));
  try {
    const logFile = join(dir, 'session.log');
    writeFileSync(logFile, 'line\n'.repeat(100));
    const upload = installationToken => {
      const calls = [];
      const result = uploadLogWithGhUploadLog({
        logFile,
        isPublic: true,
        description: 'log',
        installationToken,
        sleep: async () => {},
        runUpload: async args => {
          calls.push(args);
          return { code: 1, stdout: '', stderr: 'X Failed to create gist: HTTP 403: Resource not accessible by integration' };
        },
        publishToBranch: async () => ({ success: true, url: 'https://github.com/o/r/blob/sha/solve.log', rawUrl: 'https://github.com/o/r/raw/sha/solve.log', type: 'repository' }),
      });
      return result.then(value => ({ value, calls }));
    };
    const skipped = await upload(true);
    assert.equal(skipped.calls.length, 0, 'gh-upload-log is not run with an installation token');
    assert.equal(skipped.value.success, true);
    assert.equal(skipped.value.attempts, 0);
    const tried = await upload(false);
    assert.equal(tried.calls.length, 1, 'any other token still tries gh-upload-log first');
    assert.equal(tried.value.success, true);
    // The caller decides from GH_TOKEN, only when the branch fallback exists.
    assert.match(read('src/lib/github/index.mjs'), /publishToBranch: [^\n]+installationToken: currentHost\(\).name === 'github' && isInstallationToken\(\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F15: posting a tracked comment does not echo the API reply into the log', async () => {
  const options = [];
  const $ = opts => {
    options.push(opts);
    return async () => ({ code: 0, stdout: JSON.stringify({ id: 42, html_url: 'https://github.com/o/r/pull/1#issuecomment-42' }), stderr: '' });
  };
  const result = await postTrackedComment({ $, owner: 'o', repo: 'r', targetNumber: 1, body: 'hello' });
  assert.equal(result.ok, true);
  assert.ok(options.length > 0);
  for (const opts of options) assert.equal(opts.mirror, false);
});

const READ_PROBE = /(?<![\w)])(\$|rawDollar\$)`gh (api|repo view|issue view|pr view|pr list|issue list|search|run list|run view|release view|label list)\b/;

test('F15: no read-only gh probe mirrors its raw answer into the log', () => {
  const offenders = [];
  const walk = dir => {
    for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.mjs')) {
        read(path)
          .split('\n')
          .forEach((line, index) => {
            if (/^\s*(\/\/|\*)/.test(line) || !READ_PROBE.test(line)) return;
            // `--silent` and DELETE print nothing; a multi-line call is a write (PUT) here.
            if (/--silent\b|-X DELETE\b/.test(line) || /gh api \\$/.test(line)) return;
            offenders.push(`${path}:${index + 1}`);
          });
      }
    }
  };
  walk('src');
  assert.deepEqual(offenders, [], 'bind QUIET_PROBE (`$(QUIET_PROBE)` or `quietProbe($)`) so the answer is captured, not mirrored');
  // The issue-link repair reads the issue and the pull request as JSON.
  assert.match(read('src/lib/github/solve/results.mjs'), /const quiet = quietProbe\(command\);/);
});

test('F16: --auto-accept-invite skips an installation token instead of claiming nothing is pending', async () => {
  const lines = [];
  const log = async line => lines.push(line);
  const calls = [];
  const run = async cmd => {
    calls.push(cmd);
    throw new Error('HTTP 403: Resource not accessible by integration');
  };
  const skipped = await autoAcceptInviteForRepo('o', 'r', log, false, { run, installationToken: true });
  assert.equal(skipped.skipped, true);
  assert.equal(calls.length, 0, 'the /user endpoints are not asked');
  assert.match(lines.join('\n'), /skipped, the GitHub token is an installation token/);

  lines.length = 0;
  const failed = await autoAcceptInviteForRepo('o', 'r', log, false, { run, installationToken: false });
  assert.deepEqual(failed.unchecked, ['repository invitations', 'organization memberships']);
  assert.doesNotMatch(lines.join('\n'), /No pending invitation found/);
  assert.match(lines.join('\n'), /were not checked/);
});

test('F16: --auto-accept-invite reads every page of invitations', async () => {
  const pages = {
    '/user/repository_invitations': [[{ id: 1, repository: { full_name: 'x/y' } }], [{ id: 2, repository: { full_name: 'O/R' } }]],
    '/user/memberships/orgs': [[]],
  };
  const calls = [];
  const run = async cmd => {
    calls.push(cmd);
    const listed = Object.keys(pages).find(path => cmd === `gh api ${path} --paginate --slurp`);
    return { stdout: listed ? JSON.stringify(pages[listed]) : 'HTTP/2.0 204 No Content\r\n\r\n' };
  };
  const result = await autoAcceptInviteForRepo('o', 'r', async () => {}, false, { run, installationToken: false });
  assert.equal(result.acceptedRepo, true, 'the invitation on the second page is found');
  assert.ok(calls.includes('gh api -X PATCH /user/repository_invitations/2 --include'));
});

// F17: run checkGitHubPermissions against a fake `gh` that prints the auth
// status of a token without a "Token scopes" line.
const permissionsCheck = (tokenLine, env) => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gh-4221-'));
  try {
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf 'github.com\\n  - Active account: true\\n  - Token: ${tokenLine}\\n'\n`, { mode: 0o755 });
    const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...base } = process.env;
    // Warnings go to stderr, so both streams are read.
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(join(repoRoot, 'src/lib/github/index.mjs'))}); console.log('RESULT', await m.checkGitHubPermissions());`], { cwd: bin, env: { ...base, ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 60_000 });
    return `${run.stdout}${run.stderr}`;
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
};

test('F17: no scope warning for installation or fine-grained tokens; classic tokens still warn', { timeout: 120_000 }, () => {
  const installation = permissionsCheck('ghs_****', { GH_TOKEN: 'ghs_test' });
  assert.match(installation, /Token scopes: not applicable/);
  assert.doesNotMatch(installation, /Could not determine token scopes/);
  assert.match(installation, /RESULT true/);

  const fineGrained = permissionsCheck('github_pat_****', {});
  assert.match(fineGrained, /Token scopes: not applicable/);
  assert.doesNotMatch(fineGrained, /Could not determine token scopes/);

  const classic = permissionsCheck('gho_****', {});
  assert.match(classic, /Could not determine token scopes/, 'a classic token without scopes still warns');
});

test('F18: every test suite a file declares is run by CI', () => {
  // The suites CI runs: the pull-request profile runs `default` and release.yml
  // runs `github-integration`. A file in any other suite never runs in CI, which
  // is how 19 tests parked under `needs-triage` (#1758) went stale unnoticed.
  assert.match(read('scripts/source-test-profile.mjs'), /'scripts\/run-tests\.mjs', '--suite', 'default'/);
  assert.match(read('.github/workflows/release.yml'), /node scripts\/run-tests\.mjs --suite github-integration/);
  const ciSuites = new Set(['default', 'github-integration']);

  const marker = /(?:^|\n)\s*(?:\*|\/\/)\s*@hive-mind-test-suite\s+([A-Za-z0-9][A-Za-z0-9_,-]*)/g;
  const outside = [];
  for (const name of readdirSync(join(repoRoot, 'tests'))) {
    if (!/\.(mjs|js)$/.test(name)) continue;
    // A file without a marker is in `default`; one with markers runs in CI when
    // any of its suites does (`default,pr-essential` runs in `default`).
    const suites = [...read(`tests/${name}`).matchAll(marker)].flatMap(match => match[1].split(',')).filter(Boolean);
    if (suites.length > 0 && !suites.some(suite => ciSuites.has(suite))) outside.push(`${name}: ${suites.join(',')}`);
  }
  assert.deepEqual(outside, [], 'these tests are only in suites that CI never runs');
});
