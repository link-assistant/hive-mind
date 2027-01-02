#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand, runStrict } from '../src/lib/ci/run-command.mjs';

// Pin the CLI and its binary together. @sentry/cli 4 changes the command
// groups and the defaults for upload processing (issue #4238).
const cli = ['exec', '--yes', '--package=@sentry/cli@3.8.3', '--', 'sentry-cli'];
const target = ['--org', 'deepassistant', '--project', 'hive-mind'];
const root = process.env.SENTRY_RELEASE_DIR || fileURLToPath(new URL('../', import.meta.url));
const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

async function main() {
  if (!process.env.SENTRY_AUTH_TOKEN) {
    if (isCI) throw new Error('Set the SENTRY_AUTH_TOKEN secret to upload the release source maps.');
    console.log('SENTRY_AUTH_TOKEN is unset. Skipping source map upload.');
    return;
  }

  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (process.env.SENTRY_RELEASE_VERSION && version !== process.env.SENTRY_RELEASE_VERSION) {
    throw new Error(`The checked-out package version ${version} differs from the published version ${process.env.SENTRY_RELEASE_VERSION}.`);
  }

  const sentry = (...args) => runStrict('npm', [...cli, ...args], { cwd: root });
  console.log(`Uploading source maps for ${name}@${version}`);
  await sentry('--version');
  if (process.env.SENTRY_RECOVERY === 'true') {
    const { recoverSentry } = await import('./lib/recover-sentry.mjs');
    const git = await runStrict('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root });
    if (git.stdout.trim() !== process.env.RELEASE_COMMIT || name !== '@link-assistant/hive-mind') throw new Error('Wrong Sentry source checkout');
    const files = await runStrict('git', ['ls-files', '-z', '--', 'src', 'tests'], { cwd: root, stream: false });
    const paths = files.stdout
      .split('\0')
      .filter(file => /\.(?:m?js|map)$/u.test(file))
      .map(file => '~/' + file);
    return recoverSentry({ paths, version, head: process.env.RELEASE_COMMIT, token: process.env.SENTRY_AUTH_TOKEN, sentry });
  }
  await sentry('releases', 'new', version, ...target);
  for (const dir of ['src', 'tests']) {
    if (existsSync(join(root, dir))) {
      // These directories contain untransformed JavaScript. Keep the source
      // files in the release bundle without guessing a map for each one.
      await sentry('sourcemaps', 'upload', `./${dir}`, '--release', version, ...target, '--no-sourcemap-reference', '--url-prefix', `~/${dir}`);
    }
  }
  await sentry('releases', 'finalize', version, ...target);

  const git = await runCommand('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root });
  if (git.code === 0) await sentry('releases', 'set-commits', version, '--auto', ...target);
  else if (isCI) throw new Error('The released Git commit is required to associate Sentry commits.');
  console.log(`Uploaded source maps for ${version}`);
}

try {
  await main();
} catch (error) {
  console.error(`Sentry source map upload failed: ${error.message}`);
  process.exitCode = 1;
}
