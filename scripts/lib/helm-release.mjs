/**
 * Helm chart release logic, with injectable dependencies so it is testable.
 *
 * Why this was rewritten (issue #2082, finding F1):
 *   The previous implementation ran every git command as a bare
 *   `await $\`...\`` using command-stream, whose `$` does NOT throw on a
 *   non-zero exit code. The wrapping try/catch could therefore never fire.
 *
 *   In production `git checkout gh-pages` aborted ("Your local changes to the
 *   following files would be overwritten by checkout: helm/hive-mind/Chart.yaml")
 *   because gh-pages also carries the repository tree and the script had just
 *   rewritten Chart.yaml. The failure was swallowed, the script kept running on
 *   `main`, committed the index onto main, pushed an unchanged gh-pages ref
 *   ("Everything up-to-date"), and printed "released successfully!". The public
 *   Helm repository stayed at 0.38.8 (2025-12-11) for ~7 months of green builds.
 *
 * This version:
 *   - Runs every command through `runStrict`, restoring `set -e` semantics.
 *   - Publishes from an isolated `git worktree` instead of switching branches
 *     in the dirty release checkout, removing the failure at its source.
 *   - Copies the archive next to index.yaml so its download URL resolves.
 *   - Verifies the pushed index really contains the released version, so any
 *     future regression is a red build rather than a silent no-op.
 *
 * Issue #3552: GitHub can answer a push with a server-side fault such as
 * `remote: fatal error in commit_refs`; such pushes are retried as-is.
 *
 * The CLI supplies its YAML parser via the same bootstrap as the argument parser.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { retryGitHubOperation, wrapRunnerWithTransientRetry } from '../../src/lib/github/operation-retry.mjs';
import { CommandFailedError, runCommand, runStrict } from '../../src/lib/ci/run-command.mjs';

/** Git's well-known hash of the empty tree, used to create an orphan branch without a checkout. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export const DEFAULT_CHART_DIR = 'helm/hive-mind';
export const DEFAULT_PACKAGE_DIR = '.helm-packages';
export const DEFAULT_WORKTREE_DIR = '.helm-gh-pages';
export const PUBLISH_BRANCH = 'gh-pages';
const PUSH_ATTEMPTS = 3;
const PUSH_RETRY_DELAY_MS = 3000;

/** Route the shared retry loop's messages to the injected logger, minus verbose verdicts. */
const retryLogTo = logger => (message, meta) => meta?.level !== 'verbose' && logger.log(message);

/**
 * Run `git push` and retry it only on transient GitHub/network faults
 * (issue #3552), through the shared `retryGitHubOperation` loop. Any other
 * failure is thrown on the first attempt.
 */
export async function pushWithTransientRetry(args, { runner = runCommand, sleeper, logger = console, verbose = false, maxAttempts, delayMs = PUSH_RETRY_DELAY_MS } = {}) {
  const result = await retryGitHubOperation(() => runner('git', args, { verbose, logger }), { label: 'git push', noun: 'git', maxAttempts: maxAttempts ?? PUSH_ATTEMPTS, networkMaxAttempts: maxAttempts ?? Infinity, delayMs, ...(sleeper && { sleep: sleeper }), log: retryLogTo(logger) });
  if (result.code !== 0) {
    throw new CommandFailedError('git', args, result);
  }
  return result;
}

/**
 * Read the chart name out of a Chart.yaml document.
 * @param {string} chartYaml
 * @returns {string}
 */
export function parseChartName(chartYaml) {
  const names = chartYaml.match(/^name:.*$/gm) ?? [];
  const match = names[0]?.match(/^name:[ \t]*([a-z0-9][a-z0-9.-]*)[ \t]*(?:#.*)?$/u);
  if (names.length !== 1 || !match) {
    throw new Error('Could not determine chart name from Chart.yaml');
  }
  return match[1];
}

/**
 * Set `version` and `appVersion` in a Chart.yaml document.
 * @param {string} chartYaml
 * @param {string} version
 * @returns {string}
 */
export function updateChartVersion(chartYaml, version) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(version)) throw new Error('Invalid Helm release version');
  for (const key of ['version', 'appVersion']) {
    if (chartYaml.match(new RegExp('^' + key + ':', 'gm'))?.length !== 1) throw new Error('Expected one ' + key + ' in Chart.yaml');
  }
  return chartYaml.replace(/^appVersion:.*/m, `appVersion: "${version}"`).replace(/^version:.*/m, `version: ${version}`);
}

/**
 * Whether a Helm repository index lists the given chart version.
 *
 * Matches only standalone `version:` keys, so `apiVersion:` and `appVersion:`
 * cannot produce a false positive.
 *
 * @param {string} indexYaml
 * @param {string} version
 * @returns {boolean}
 */
export function indexContainsVersion(indexYaml, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*-?\\s*version:\\s*["']?${escaped}["']?\\s*$`, 'm').test(indexYaml);
}

/**
 * Package and publish the Helm chart to the gh-pages branch.
 *
 * @param {object} opts
 * @param {string} opts.version
 * @param {string} opts.helmRepoUrl
 * @param {string} opts.githubActor
 * @param {string} [opts.chartDir]
 * @param {string} [opts.packageDir]
 * @param {string} [opts.worktreeDir]
 * @param {typeof runCommand} [opts.runner] Soft runner; failures become throws via runStrict.
 * @param {object} [opts.fs] Injectable filesystem (readFileSync/writeFileSync/existsSync/copyFileSync/mkdirSync/rmSync).
 * @param {(ms: number) => Promise<void>} [opts.sleeper] Delay between transient push retries (issue #3552).
 * @param {Console} [opts.logger]
 * @param {boolean} [opts.verbose]
 * @returns {Promise<{published: boolean, version: string, chartName: string, archive: string}>}
 */
export async function releaseHelmChart({ parseYaml, version, helmRepoUrl, githubActor, chartDir = DEFAULT_CHART_DIR, packageDir = DEFAULT_PACKAGE_DIR, worktreeDir = DEFAULT_WORKTREE_DIR, runner = runCommand, fs = { readFileSync, writeFileSync, existsSync, copyFileSync, lstatSync, mkdirSync, rmSync }, sleeper, logger = console, verbose = false }) {
  if (!version) {
    throw new Error('Version is required');
  }

  const parse = parseYaml ?? (await import('yaml')).parse;
  const hash = value => {
    const id = value.trim();
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(id)) throw new Error('Invalid Git object ID in Helm release');
    return id;
  };
  // Network git (fetch, ls-remote) goes through the shared retry loop; local
  // commands pass straight through (issue #3552).
  const retryingRunner = wrapRunnerWithTransientRetry(runner, { ...(sleeper && { sleep: sleeper }), log: retryLogTo(logger) });
  const strict = (command, args) => runStrict(command, args, { runner: retryingRunner, verbose, logger });
  const soft = (command, args) => retryingRunner(command, args, { verbose, logger });
  const push = args => pushWithTransientRetry(args, { runner, sleeper, logger, verbose });
  const chartPath = `${chartDir}/Chart.yaml`;

  logger.log(`Releasing Helm chart version ${version}...`);

  await strict('git', ['config', 'user.name', githubActor]);
  await strict('git', ['config', 'user.email', `${githubActor}@users.noreply.github.com`]);

  // Update Chart.yaml. Note this dirties the release checkout — which is
  // precisely why publishing must happen in a separate worktree below.
  logger.log(`Updating ${chartPath} to version ${version}...`);
  const chartYaml = fs.readFileSync(chartPath, 'utf8');
  const chartName = parseChartName(chartYaml);
  fs.writeFileSync(chartPath, updateChartVersion(chartYaml, version));

  logger.log('Linting Helm chart...');
  await strict('helm', ['lint', chartDir]);

  logger.log('Packaging Helm chart...');
  fs.mkdirSync(packageDir, { recursive: true });
  const archive = `${chartName}-${version}.tgz`;
  const archivePath = `${packageDir}/${archive}`;
  if (fs.existsSync(archivePath)) throw new Error('Refusing to reuse an existing Helm package');
  await strict('helm', ['package', chartDir, '-d', packageDir]);
  if (!fs.existsSync(archivePath)) {
    throw new Error(`helm package did not produce ${archivePath}`);
  }

  // Create gh-pages on the remote if it does not exist yet. Done with plumbing
  // so the release checkout is never touched.
  const probe = ['ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/' + PUBLISH_BRANCH];
  const branch = await soft('git', probe);
  if (branch.code === 0) {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?\trefs\/heads\/gh-pages$/u.test(branch.stdout.trim())) throw new Error('Incomplete gh-pages branch reply');
  } else if (branch.code === 2 && !branch.stdout.trim()) {
    logger.log(`Creating ${PUBLISH_BRANCH} branch...`);
    const commit = await strict('git', ['commit-tree', EMPTY_TREE, '-m', `Initialize ${PUBLISH_BRANCH} branch for Helm charts`]);
    await push(['push', 'origin', `${hash(commit.stdout)}:refs/heads/${PUBLISH_BRANCH}`]);
  } else {
    throw new CommandFailedError('git', probe, branch);
  }

  await strict('git', ['fetch', 'origin', `+refs/heads/${PUBLISH_BRANCH}:refs/remotes/origin/${PUBLISH_BRANCH}`]);

  let expected;
  const digest = createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  const verifyIndex = (yaml, checksum = digest) => {
    const entries = parse(yaml)?.entries?.[chartName];
    const matches = Array.isArray(entries) ? entries.filter(entry => entry?.version === version) : [];
    const url = helmRepoUrl.replace(/\/$/u, '') + '/' + archive;
    if (matches.length !== 1 || matches[0].digest !== checksum || !Array.isArray(matches[0].urls) || matches[0].urls[0] !== url) {
      throw new Error('Helm release verification failed for ' + chartName + '@' + version);
    }
  };
  if (fs.existsSync(worktreeDir)) throw new Error('Helm worktree directory already exists');
  await strict('git', ['worktree', 'add', '--detach', worktreeDir, 'FETCH_HEAD']);
  try {
    // The archive must sit next to index.yaml, otherwise the generated download
    // URL points at a path that does not exist on GitHub Pages.
    const indexPath = `${worktreeDir}/index.yaml`;
    const destination = `${worktreeDir}/${archive}`;
    for (const file of [destination, indexPath]) {
      try {
        if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file in the Helm worktree');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (fs.existsSync(destination)) {
      // Helm records packaging times. Compare the member names, lengths,
      // modes and exact payloads, then reuse the published bytes for GitHub.
      const stored = createHash('sha256').update(fs.readFileSync(destination)).digest('hex');
      verifyIndex(fs.readFileSync(indexPath, 'utf8'), stored);
      if (stored !== digest && chartContent(destination) !== chartContent(archivePath)) throw new Error('Existing Helm package content differs from release source');
      fs.copyFileSync(destination, archivePath);
      logger.log('Verified existing Helm package ' + archive + ' sha256:' + stored);
      return { published: true, version, chartName, archive };
    }
    if (fs.existsSync(indexPath) && parse(fs.readFileSync(indexPath, 'utf8'))?.entries?.[chartName]?.some(entry => entry.version === version)) throw new Error('Helm index points at a missing package');
    fs.copyFileSync(archivePath, destination);
    const indexArgs = ['repo', 'index', worktreeDir, '--url', helmRepoUrl];
    if (fs.existsSync(indexPath)) {
      // Merging preserves the `created` timestamps of previously published charts.
      indexArgs.push('--merge', indexPath);
    }
    await strict('helm', indexArgs);
    verifyIndex(fs.readFileSync(indexPath, 'utf8'));

    await strict('git', ['-C', worktreeDir, 'add', '-f', '--', 'index.yaml', archive]);

    const diffArgs = ['-C', worktreeDir, 'diff', '--cached', '--quiet', '--exit-code'];
    const diff = await soft('git', diffArgs);
    if (diff.code === 1) await strict('git', ['-C', worktreeDir, 'commit', '-m', 'Release Helm chart version ' + version]);
    else if (diff.code !== 0) throw new CommandFailedError('git', diffArgs, diff);
    expected = hash((await strict('git', ['-C', worktreeDir, 'rev-parse', 'HEAD'])).stdout);
    verifyIndex((await strict('git', ['show', expected + ':index.yaml'])).stdout);
    const blob = hash((await strict('git', ['hash-object', archivePath])).stdout);
    if (hash((await strict('git', ['rev-parse', expected + ':' + archive])).stdout) !== blob) throw new Error('Committed Helm archive differs from package');
    await push(['-C', worktreeDir, 'push', 'origin', expected + ':refs/heads/' + PUBLISH_BRANCH]);
  } finally {
    await strict('git', ['worktree', 'remove', '--force', worktreeDir]);
  }

  // Verify the push actually landed. Reading the index back out of the remote
  // ref is immediate and authoritative, unlike fetching the Pages URL which is
  // subject to CDN propagation lag.
  logger.log(`Verifying ${chartName}@${version} is present in the published index...`);
  await strict('git', ['fetch', 'origin', `+refs/heads/${PUBLISH_BRANCH}:refs/remotes/origin/${PUBLISH_BRANCH}`]);
  const fetched = hash((await strict('git', ['rev-parse', 'FETCH_HEAD'])).stdout);
  if (fetched !== expected) throw new Error('Helm release verification failed for ' + version + ' on gh-pages');
  logger.log(`Helm chart version ${version} released successfully!`);
  return { published: true, version, chartName, archive };
}

// GNU tar on the release runner. Read to stdout only, never extract paths.
function chartContent(path) {
  const read = flags => execFileSync('tar', [flags, path], { maxBuffer: 16 * 1024 * 1024, timeout: 30000, env: { ...process.env, LC_ALL: 'C' } });
  const listing = read('-tvzf')
    .toString()
    .trimEnd()
    .split('\n')
    .map(line => {
      const row = /^(-[rwx-]{9})\s+\S+\s+(\d+) \d{4}-\d{2}-\d{2} \d{2}:\d{2} ([\w./-]+)$/u.exec(line);
      if (!row) throw new Error('Unsupported Helm archive member');
      return [row[1], row[2], row[3]];
    });
  return createHash('sha256').update(JSON.stringify(listing)).update(read('-xOzf')).digest('hex');
}
