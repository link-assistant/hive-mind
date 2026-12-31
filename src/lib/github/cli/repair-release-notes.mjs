#!/usr/bin/env node
/**
 * Rebuild the notes of already published GitHub releases from CHANGELOG.md
 * with the structure-preserving formatter (issue #3445).
 *
 * Until issue #3445 the release formatter trimmed every line, which moved the
 * continuation paragraphs and nested lists of a changeset out of its list item
 * (v2.37.1 and hundreds of earlier releases); older formatter versions also
 * dropped list markers, whole change sections or everything after a `---`.
 * This script finds those releases and, with --apply, rewrites their body.
 *
 * Usage:
 *   node scripts/repair-release-notes.mjs [--repository owner/repo] [--tag v2.37.1 ...]
 *        [--releases-file releases.json] [--changelog CHANGELOG.md]
 *        [--lookup-prs] [--apply] [--backup-dir dir] [--verbose]
 *
 * Without --apply it only reports what it would change (dry run). With
 * --backup-dir every original body is saved as <tag>.md before it is replaced.
 *
 * Uses only Node built-ins and the gh CLI.
 */

import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { readRelease, releaseDiagnostic, relatedPulls, updateNotes, validateRelease } from '../automation/release/verification.mjs';
import { ghList } from '../automation/actions.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { planReleaseRepair } from '../automation/release/format-release-notes.mjs';

function parseArgs(argv) {
  const options = { repository: process.env.GITHUB_REPOSITORY || 'link-assistant/hive-mind', tags: [], releasesFile: '', changelog: 'CHANGELOG.md', lookupPrs: false, apply: false, backupDir: '', verbose: false, delayMs: 1000 };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg);
      return value;
    };
    if (arg === '--repository') options.repository = next();
    else if (arg === '--tag') options.tags.push(...next().split(',').filter(Boolean));
    else if (arg === '--releases-file') options.releasesFile = next();
    else if (arg === '--changelog') options.changelog = next();
    else if (arg === '--lookup-prs') options.lookupPrs = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--backup-dir') options.backupDir = next();
    else if (arg === '--delay-ms') options.delayMs = Number(next());
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isSafeInteger(options.delayMs) || options.delayMs < 0 || options.delayMs > 2147483647) throw new Error('Invalid repair delay');
  validateRelease(options.repository, 'v0.0.0');
  return options;
}

async function loadReleases(options) {
  if (options.releasesFile) return JSON.parse(readFileSync(options.releasesFile, 'utf8'));
  return ghList('repos/' + options.repository + '/releases?per_page=100');
}

async function lookupPrNumbersFor(repository, commitHashes) {
  const numbers = new Set();
  for (const sha of new Set(commitHashes)) {
    for (const number of await relatedPulls(repository, sha)) numbers.add(number);
  }
  return [...numbers];
}

const sleep = interruptibleDelay;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const changelog = readFileSync(options.changelog, 'utf8');
  let releases = await loadReleases(options);
  if (options.tags.length > 0) releases = releases.filter(release => options.tags.includes(release.tag_name));
  if (!Array.isArray(releases) || !releases.length || options.tags.some(tag => !releases.some(release => release.tag_name === tag))) throw new Error('Missing requested release records');
  if (new Set(releases.map(release => release.tag_name)).size !== releases.length) throw new Error('Duplicate release records');
  for (const release of releases) {
    validateRelease(options.repository, release.tag_name, release.id);
    if (release.error || release.errors || release.message || (release.body != null && typeof release.body !== 'string')) throw new Error('Invalid release snapshot');
  }
  if (options.backupDir) mkdirSync(options.backupDir, { recursive: true });

  const summary = { checked: 0, repair: 0, repaired: 0, failed: 0, skipped: {} };
  for (const release of releases) {
    summary.checked++;
    const plan = await planReleaseRepair({
      release,
      changelog,
      lookupPrNumbers: options.lookupPrs ? hashes => lookupPrNumbersFor(options.repository, hashes) : undefined,
      sanitize: text => sanitizeForPublication(text),
    });
    if (plan.action === 'skip') {
      summary.skipped[plan.reason] = (summary.skipped[plan.reason] || 0) + 1;
      if (options.verbose) console.log(`${release.tag_name}: skip (${plan.reason})`);
      continue;
    }
    summary.repair++;
    console.log(`${release.tag_name}: ${options.apply ? 'repairing' : 'would repair'} (${plan.reason})`);
    if (options.verbose) console.log(plan.body.replace(/^/gm, '    | '));
    if (!options.apply) continue;
    try {
      const live = await readRelease(options.repository, release.tag_name, release.id);
      if (live.body !== release.body) throw new Error('Release snapshot is stale');
      if (options.backupDir) {
        const backup = join(options.backupDir, release.tag_name + '.md');
        writeFileSync(backup, release.body || '', { flag: 'wx', mode: 0o600 });
        if (readFileSync(backup, 'utf8') !== (release.body || '')) throw new Error('Release backup incomplete');
      }
      await updateNotes(options.repository, live, plan.body);
      summary.repaired++;
      await sleep(options.delayMs);
    } catch (error) {
      summary.failed++;
      console.error(`${release.tag_name}: repair failed: ${releaseDiagnostic(error)}`);
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (summary.failed > 0) process.exit(1);
}

main().catch(error => {
  console.error('Release repair failed:', releaseDiagnostic(error));
  process.exitCode = 1;
});
