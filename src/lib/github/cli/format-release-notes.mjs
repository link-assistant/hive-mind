#!/usr/bin/env node
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import { readRelease, releaseDiagnostic, releasePulls, updateNotes } from '../automation/release/verification.mjs';
import { PACKAGE_NAME, buildReleaseBody, buildReleaseDescription, hasGeneratedFooter } from '../automation/release/format-release-notes.mjs';

/**
 * Script to format GitHub release notes with proper formatting:
 * - Keep the changelog's Markdown structure (indented paragraphs and nested
 *   lists stay inside their list item, every change section is kept), see
 *   src/lib/github/automation/release/format-release-notes.mjs and issue #3445
 * - Add links to ALL PRs that contain the release commits (if found)
 * - Add shields.io NPM version badge
 * - Format nicely with proper markdown
 *
 * PR Detection Logic (Issue #1271 fix):
 * 1. Extract ALL commit hashes from changelog entries (not just the first)
 * 2. Fall back to --commit-sha argument (passed from workflow)
 * 3. Look up PRs for EACH commit hash via GitHub API
 * 4. Collect all unique PR numbers and display them all
 * 5. If no PRs found, simply don't display any PR link (no guessing)
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 *
 * Note: Uses --release-version instead of --version to avoid conflict with yargs' built-in --version flag.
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
        describe: 'Version number (e.g., v0.8.36)',
      })
      .option('release-id', {
        type: 'string',
        default: getenv('RELEASE_ID', ''),
        describe: 'GitHub release ID',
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
      })
      .option('verbose', {
        type: 'boolean',
        default: getenv('VERBOSE', '') === 'true',
        describe: 'Print the formatted description (issue #3445)',
      }),
});

const releaseId = config.releaseId;
const version = config.releaseVersion;
const repository = config.repository;
const passedCommitSha = config.commitSha;
const verbose = Boolean(config.verbose);

if (!releaseId || !version || !repository) {
  console.error('Usage: format-release-notes.mjs --release-id <releaseId> --release-version <version> --repository <repository> [--commit-sha <sha>]');
  process.exit(1);
}

try {
  const tag = version.startsWith('v') ? version : 'v' + version;
  const releaseData = await readRelease(repository, tag, releaseId);
  const currentBody = releaseData.body || '';

  // Skip if already formatted (has the generated npm badge footer). A
  // shields.io image inside a changeset's own text does not count.
  if (hasGeneratedFooter(currentBody)) {
    console.log('Release notes already formatted');
    process.exit(0);
  }

  // Issue #3445: keep the Markdown structure exactly as changesets wrote it.
  // Continuation paragraphs and nested lists of a changeset are indented under
  // their list item; trimming every line (as before) moved them out of the
  // list. Every `### Major/Minor/Patch Changes` section is kept, and the notes
  // are no longer cut at the first `---` or `###` inside a changeset's text.
  const { description: cleanDescription, sections, commitHashes } = buildReleaseDescription(currentBody);
  if (!cleanDescription) {
    throw new Error('Release notes are empty. Check the source changelog.');
  }
  console.log(`Found ${sections.length} change section(s): ${sections.map(section => section.type).join(', ') || 'none'}`);
  console.log(`Found ${commitHashes.length} commit hash(es) in changelog: ${commitHashes.join(', ') || 'none'}`);
  if (verbose) {
    console.log('Formatted description:');
    console.log(await sanitizeForPublication(cleanDescription));
  }

  const prNumbers = await releasePulls({ repository, tag, commitHashes, passedCommitSha });

  // Build formatted release notes
  const versionWithoutV = version.replace(/^v/, '');
  const formattedBody = buildReleaseBody({ description: cleanDescription, version: versionWithoutV, prNumbers, packageName: PACKAGE_NAME });

  await updateNotes(repository, releaseData, await sanitizeForPublication(formattedBody));

  console.log(`Formatted release notes for v${versionWithoutV}`);
  if (prNumbers.length > 0) {
    console.log(`   - Added link(s) to PR(s): ${prNumbers.map(n => `#${n}`).join(', ')}`);
  }
  console.log('   - Added shields.io npm badge');
  console.log('   - Cleaned up formatting');
} catch (error) {
  console.error('Error formatting release notes:', releaseDiagnostic(error));
  process.exit(1);
}
