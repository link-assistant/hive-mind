#!/usr/bin/env node
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Create GitHub Release from CHANGELOG.md
 * Usage: node scripts/create-github-release.mjs --release-version <version> --repository <repository>
 *   release-version: Version number (e.g., 1.0.0)
 *   repository: GitHub repository (e.g., owner/repo)
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 */

import { readFileSync } from 'fs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';

import { readRelease, reconcileWrite, releaseDiagnostic, releasePulls, validateRelease } from '../automation/release/verification.mjs';
import { publishedSource } from '../automation/release/provenance.mjs';
import { verifyTag } from '../automation/release/access.mjs';
import { ghApi } from '../automation/actions.mjs';
import { execFileSync } from 'node:child_process';
import { extractChangelogSection, buildReleaseDescription, buildReleaseBody, normalizeMarkdown } from '../automation/release/format-release-notes.mjs';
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
      }),
});

const { releaseVersion: version, repository } = config;

if (!version || !repository) {
  console.error('Error: Missing required arguments');
  console.error('Usage: node scripts/create-github-release.mjs --release-version <version> --repository <repository>');
  process.exit(1);
}

const tag = `v${version}`;

try {
  validateRelease(repository, tag);
  const source = process.env.RELEASE_FROM_NPM === 'true' ? await publishedSource(version, { expected: process.env.RELEASE_COMMIT }) : null;
  const head = source?.head ?? execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 30000 }).trim();
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('Cannot identify the release checkout');
  // Read CHANGELOG.md
  const changelog = source?.changelog ?? readFileSync('./CHANGELOG.md', 'utf8');

  // Extract changelog entry for this version: the lines between its `## x.y.z`
  // heading and the next `## ` heading. The heading must match the whole line,
  // so 2.3.1 never reads the section of 2.3.10 (issue #3445).
  let releaseNotes = extractChangelogSection(changelog, version);

  if (!releaseNotes) {
    releaseNotes = `Release ${version}`;
  }

  const endpoint = 'repos/' + repository;
  const body = await sanitizeForPublication(releaseNotes);
  const payload = { tag_name: tag, name: version, body, target_commitish: head, ...(process.env.RELEASE_COMMIT && { make_latest: 'false' }) };
  const existing = await readRelease(repository, tag, undefined, { allowMissing: true });
  if (!existing) await verifyTag(repository, tag, head, { allowMissing: true });
  const verify = async () => {
    const release = await readRelease(repository, tag);
    await verifyTag(repository, tag, head);
    if (release.name !== version) throw new Error('Release title mismatch');
    if (release.body !== body) {
      if (!existing) throw new Error('Release notes differ from version changelog');
      const { description, commitHashes } = buildReleaseDescription(body);
      const prNumbers = await releasePulls({ repository, tag, commitHashes, passedCommitSha: head });
      const formatted = await sanitizeForPublication(buildReleaseBody({ description, version, prNumbers }));
      if (normalizeMarkdown(release.body) !== normalizeMarkdown(formatted)) throw new Error('Release notes differ from version changelog');
    }
    if (existing && existing.id !== release.id) throw new Error('Release changed during verification');
  };
  if (existing) await verify();
  else await reconcileWrite(() => ghApi(endpoint + '/releases', { method: 'POST', body: payload, singleAttempt: true }), verify);
  console.log('Verified GitHub release ' + tag);
} catch (error) {
  console.error('Error creating release:', releaseDiagnostic(error));
  process.exitCode = 1;
}
