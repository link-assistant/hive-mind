#!/usr/bin/env node
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { readRelease, releaseDiagnostic } from '../automation/release/verification.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Format GitHub release notes using the format-release-notes.mjs script
 * Usage: node scripts/format-github-release.mjs --release-version <version> --repository <repository> --commit-sha <commit_sha>
 *   release-version: Version number (e.g., 1.0.0)
 *   repository: GitHub repository (e.g., owner/repo)
 *   commit_sha: Commit SHA for PR detection
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 */

// Load use-m dynamically
const use = await ensureUseM();

const { makeConfig } = await use('lino-arguments');

// Parse CLI arguments using lino-arguments
// Note: Using --release-version instead of --version to avoid conflict with yargs' built-in --version flag
const config = makeConfig({
  yargs: ({ yargs, getenv }) =>
    yargs
      .option('release-version', {
        type: 'string',
        default: getenv('VERSION', ''),
        describe: 'Version number (e.g., 1.0.0)',
      })
      .option('repository', {
        type: 'string',
        default: getenv('REPOSITORY', ''),
        describe: 'GitHub repository (e.g., owner/repo)',
      })
      .option('commit-sha', {
        type: 'string',
        default: getenv('COMMIT_SHA', ''),
        describe: 'Commit SHA for PR detection',
      }),
});

const { releaseVersion: version, repository, commitSha } = config;

if (!version || !repository || !commitSha) {
  console.error('Error: Missing required arguments');
  console.error('Usage: node scripts/format-github-release.mjs --release-version <version> --repository <repository> --commit-sha <commit_sha>');
  process.exit(1);
}

const tag = `v${version}`;

try {
  if (!/^[a-f0-9]{7,40}$/i.test(commitSha)) throw new Error('Invalid release commit');
  const { id } = await readRelease(repository, tag);
  const script = fileURLToPath(new URL('./format-release-notes.mjs', import.meta.url));
  execFileSync(process.execPath, [script, '--release-id', String(id), '--release-version', tag, '--repository', repository, '--commit-sha', commitSha], { stdio: 'inherit' });
} catch (error) {
  console.error('Error formatting release:', releaseDiagnostic(error));
  process.exitCode = 1;
}
