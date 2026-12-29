/** @hive-mind-test-suite default */
// Issue #4248: stacked follow-up pull requests into a feature branch (for example
// #4257 and #4260 into `issue-4248-…`) failed "Check for Changesets" because the
// feature branch's pull request already added the one allowed changeset.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repoRoot, 'scripts', 'validate-changeset.mjs');
// The script imports the retry helper and its dependencies relative to itself.
const scriptLibs = ['lib/github/operation-retry-sync.mjs', 'lib/github/operation-retry.mjs', 'lib/runtime/interruptible-sleep.mjs', 'lib/git-hosting/routing.mjs', 'lib/git-hosting/context.mjs', 'lib/git-hosting/hosts.mjs', 'lib/git-hosting/transport.mjs', 'lib/network/retry.mjs', 'lib/network/policy.mjs', 'lib/runtime/errors/transient-errors.mjs', 'lib/network/retry-window.mjs', 'lib/config/env-config.mjs'];

async function stackedRepository(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-changeset-stacked-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = async (file, content, message) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.copyFile(script, path.join(root, 'scripts', 'validate-changeset.mjs'));
  for (const lib of scriptLibs) {
    const target = path.join(root, 'src', lib);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(repoRoot, 'src', lib), target);
  }
  await commit('README.md', 'base\n', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  await commit('.changeset/feature.md', "---\n'@link-assistant/hive-mind': minor\n---\n\nFeature change\n", 'feature changeset');
  const featureSha = await commit('src/feature.txt', 'feature\n', 'feature code');
  git('checkout', '-q', '-b', 'follow-up');
  const followUpSha = await commit('src/feature.txt', 'follow-up\n', 'follow-up fix');
  return { root, featureSha, followUpSha };
}

function validate(root, env) {
  const inherited = { ...process.env };
  for (const name of ['GITHUB_BASE_REF', 'GITHUB_BASE_SHA', 'GITHUB_HEAD_SHA', 'GITHUB_DEFAULT_BRANCH', 'BASE_SHA', 'HEAD_SHA']) delete inherited[name];
  return spawnSync(process.execPath, ['scripts/validate-changeset.mjs'], { cwd: root, encoding: 'utf8', env: { ...inherited, ...env } });
}

test('a follow-up PR into a feature branch counts the changeset the feature branch adds to the default branch', { timeout: 60_000 }, async t => {
  const { root, featureSha, followUpSha } = await stackedRepository(t);
  const pr = { GITHUB_BASE_REF: 'feature', GITHUB_BASE_SHA: featureSha, GITHUB_HEAD_SHA: followUpSha };

  const legacy = validate(root, pr);
  assert.equal(legacy.status, 1, legacy.stdout + legacy.stderr);
  assert.match(legacy.stderr, /No changeset found/);

  const stacked = validate(root, { ...pr, GITHUB_DEFAULT_BRANCH: 'main' });
  assert.equal(stacked.status, 0, stacked.stdout + stacked.stderr);
  assert.match(stacked.stdout, /targets 'feature', not 'main'/);
  assert.match(stacked.stdout, /Found 1 changeset file\(s\)[\s\S]*feature\.md/);
});

test('a PR into the default branch still has to add its own changeset', { timeout: 60_000 }, async t => {
  const { root, followUpSha } = await stackedRepository(t);
  const featureParent = execFileSync('git', ['rev-parse', `${followUpSha}~1`], { cwd: root, encoding: 'utf8' }).trim();
  const result = validate(root, { GITHUB_BASE_REF: 'main', GITHUB_BASE_SHA: featureParent, GITHUB_HEAD_SHA: followUpSha, GITHUB_DEFAULT_BRANCH: 'main' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /No changeset found/);
});
