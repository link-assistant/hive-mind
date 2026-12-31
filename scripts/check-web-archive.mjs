#!/usr/bin/env node
import { fetchJsonWithRetry } from '../src/lib/network/retry.mjs';

/**
 * Check broken links against the Wayback Machine (web.archive.org)
 *
 * This script reads the lychee link checker output (markdown format),
 * extracts broken URLs, and checks each one against the Wayback Machine API.
 * It then outputs a report with:
 * - Links that have a web archive version (with suggestion to replace)
 * - Links that have no web archive version (clearly marked as unrecoverable)
 *
 * Usage:
 *   node scripts/check-web-archive.mjs
 *
 * Environment variables:
 *   - LYCHEE_OUTPUT: Path to lychee markdown output file (default: lychee/out.md)
 *   - RECOVERED_URLS: Optional file of URLs (one per line) to treat as healthy
 *
 * GitHub Actions outputs:
 *   - all_archived: 'true' if all broken links have a web archive version
 *
 * Exit codes:
 *   - 0: All broken links have web archive versions (or all recovered)
 *   - 1: Some broken links have no web archive version, or lychee reported an
 *        error that has no http(s) URL to look up (missing local file, ...)
 */

import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const WAYBACK_API = 'https://archive.org/wayback/available?url=';

/**
 * Write output to GitHub Actions output file
 * @param {string} name - Output name
 * @param {string} value - Output value
 */
function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
  console.log(`${name}=${value}`);
}

/**
 * Extract the "Errors per input" section of a lychee markdown report.
 *
 * Everything after it - most importantly "## Redirects per input" - describes
 * links that resolved successfully, so scanning the whole report would make
 * every redirected link look broken. Reports without that heading (older
 * lychee versions, hand-written fixtures) are parsed in full.
 *
 * @param {string} content - The markdown content from lychee
 * @returns {string} The errors section, or the whole document when there is none
 */
export function extractErrorsSection(content) {
  const lines = content.split('\n');
  const start = lines.findIndex(line => /^#+\s+Errors per input\s*$/.test(line));
  if (start === -1) {
    return content;
  }
  const heading = /^(#+)\s/.exec(lines[start])[1].length;
  const section = [];
  for (const line of lines.slice(start + 1)) {
    const next = /^(#+)\s/.exec(line);
    if (next && next[1].length <= heading) {
      break; // a sibling or parent heading ends the errors section
    }
    section.push(line);
  }
  return section.join('\n');
}

// Count individual failures before deduplicating URLs. A format change or
// truncated report must never turn an unrecognized failure into a success.
export function parseFailureEntries(content) {
  const entries = [];
  let complete = true;
  const counts = new Map();
  for (const line of content.split('\n')) {
    const row = /^\|[^|]*\s(Errors|Timeouts|Unknown)\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (!row) continue;
    if (counts.has(row[1]) || !/^\d+$/.test(row[2])) complete = false;
    counts.set(row[1], Number(row[2]));
  }
  for (const line of extractErrorsSection(content).split('\n')) {
    if (!line.trim() || /^#+\s/.test(line) || /^\|/.test(line)) continue;
    const match = /^\s*[*-]\s+\[(4\d\d|5\d\d|ERROR|TIMEOUT|UNKNOWN)\]\s+(?:<([^<>\s]+)>|([^<>\s|]+))(?=\s|\||$)/i.exec(line);
    if (!match) {
      complete = false;
      continue;
    }
    const link = match[2] ?? match[3];
    if (/^https?:/i.test(link) && !URL.canParse(link)) complete = false;
    entries.push({ link, status: match[1].toUpperCase() });
  }
  if (counts.size && (!counts.has('Errors') || [...counts.values()].reduce((a, b) => a + b, 0) !== entries.length)) complete = false;
  return { entries, complete: complete && entries.length > 0 };
}

export function extractBrokenLinks(content) {
  const { entries, complete } = parseFailureEntries(content);
  const urls = new Set();
  const others = new Set();
  for (const { link } of entries) (/^https?:\/\//i.test(link) ? urls : others).add(link);
  return { urls: [...urls], others: [...others], complete };
}

/**
 * Extract broken http(s) URLs from lychee markdown output.
 * @param {string} content - The markdown content from lychee
 * @returns {string[]} Array of broken URLs
 */
export function extractBrokenUrls(content) {
  return extractBrokenLinks(content).urls;
}

function validTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return false;
  const date = new Date(value.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6Z'));
  return Number.isFinite(date.getTime()) && date.toISOString().replace(/\D/g, '').slice(0, 14) === value;
}

// null means the lookup failed or the snapshot could not be verified.
// Only an explicit empty snapshot collection proves an unsuccessful search.
export async function checkWaybackMachine(url, fetchImpl = fetch) {
  const apiUrl = WAYBACK_API + encodeURIComponent(url);
  const unknown = { available: null, archiveUrl: null, timestamp: null };
  try {
    const { response, data } = await fetchJsonWithRetry(
      apiUrl,
      {
        headers: { 'User-Agent': 'broken-link-checker/1.0 (GitHub Actions CI)' },
        signal: AbortSignal.timeout(10000),
      },
      { fetchImpl }
    );
    const snapshots = data?.archived_snapshots;
    if (response.status !== 200 || !snapshots || typeof snapshots !== 'object' || Array.isArray(snapshots) || data.error || data.errors || data.message) {
      console.warn('  Wayback lookup unverified (HTTP ' + response.status + ')');
      return unknown;
    }
    if (!Object.keys(snapshots).length) return { ...unknown, available: false };
    const snapshot = snapshots.closest;
    if (snapshot?.available !== true || String(snapshot.status) !== '200' || !validTimestamp(snapshot.timestamp) || typeof snapshot.url !== 'string') return unknown;
    const archiveUrl = snapshot.url.replace(/^http:\/\//, 'https://');
    if (archiveUrl !== 'https://web.archive.org/web/' + snapshot.timestamp + '/' + url) return unknown;
    return { available: true, archiveUrl, timestamp: snapshot.timestamp };
  } catch (error) {
    console.warn('  Wayback lookup failed (' + error.name + ')');
    return unknown;
  }
}

/**
 * Render a Wayback Machine timestamp (YYYYMMDDHHmmss) as a readable date
 * @param {string} timestamp - e.g. "20231015143022"
 * @returns {string} Date formatted as YYYY-MM-DD
 */
function formatTimestamp(timestamp) {
  if (!timestamp || timestamp.length < 8) {
    return timestamp;
  }
  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(4, 6);
  const day = timestamp.slice(6, 8);
  return `${year}-${month}-${day}`;
}

/**
 * Report lychee errors that have no http(s) URL to look up in the Wayback
 * Machine. Local files and unresolvable root-relative links have no archived
 * equivalent, so they can never be `all_archived` and always fail the check.
 * @param {string[]} unarchivableLinks - Broken links that are not http(s) URLs
 */
function reportUnarchivableLinks(unarchivableLinks) {
  if (unarchivableLinks.length === 0) {
    return;
  }

  console.log(`✗ ${unarchivableLinks.length} broken link(s) cannot be checked against the Web Archive:`);
  for (const link of unarchivableLinks) {
    console.log(`  ${link}`);
    console.log('::error title=Broken link - not recoverable from the Web Archive::' + `Broken link detected: ${link}\n` + 'It is not an http(s) URL (missing file, unresolvable relative link, ...),\n' + 'so the Wayback Machine cannot provide a fallback.\n' + 'How to fix: correct the path, restore the missing file, or pass --root-dir\n' + 'to lychee so root-relative links resolve.');
  }
  console.log('');
}

/**
 * Report broken links that have a Wayback Machine snapshot as suggestions
 * @param {Array<{url: string, archiveUrl: string, date: string}>} withArchive - Archived links
 */
function reportArchivedLinks(withArchive) {
  if (withArchive.length === 0) {
    return;
  }

  console.log(`✓ ${withArchive.length} broken link(s) have Web Archive versions - consider replacing:`);
  for (const { url, archiveUrl, date } of withArchive) {
    console.log(`  Original: ${url}`);
    console.log(`  Archive (${date}): ${archiveUrl}`);
    console.log('');
  }

  // Print GitHub Actions annotations as suggestions (one per link)
  for (const { url, archiveUrl, date } of withArchive) {
    console.log(`::notice title=Broken link - Web Archive available (${date})::` + `Broken link detected: ${url}\n` + `A Web Archive snapshot from ${date} is available.\n` + `Suggested fix: replace the broken link with the archived version:\n` + `  ${archiveUrl}`);
  }
}

/**
 * Report broken links that have no Wayback Machine snapshot as errors
 * @param {string[]} withoutArchive - Broken URLs with no archived version
 */
function reportUnarchivedUrls(withoutArchive) {
  if (withoutArchive.length === 0) {
    return;
  }

  console.log(`✗ ${withoutArchive.length} broken link(s) have NO Web Archive version:`);
  for (const url of withoutArchive) {
    console.log(`  ${url}`);
  }
  console.log('');

  // Print GitHub Actions annotations as errors (one per link)
  for (const url of withoutArchive) {
    console.log(`::error title=Broken link - No Web Archive fallback::` + `Broken link detected: ${url}\n` + `No archived version was found in the Wayback Machine.\n` + `How to fix:\n` + `  1. Find an updated URL for the same or equivalent content and replace the link.\n` + `  2. Remove the link if the content is no longer relevant.\n` + `  3. Add the URL to .lycheeignore if it is a known false positive (e.g. localhost, example.com).`);
  }
}

/**
 * Main function
 */
async function main() {
  const lycheeOutput = process.env.LYCHEE_OUTPUT || 'lychee/out.md';

  console.log('=== Web Archive Fallback Check ===\n');
  console.log(`Reading lychee output from: ${lycheeOutput}\n`);

  // This step only runs after lychee reported broken links, so a missing
  // report is an error, never "everything archived" (issue #4025).
  if (!existsSync(lycheeOutput)) {
    console.log(`::error title=Web Archive check::No lychee report at ${lycheeOutput}; cannot tell which links are broken.`);
    setOutput('all_archived', 'false');
    process.exit(1);
  }

  const content = readFileSync(lycheeOutput, 'utf-8');
  const { urls: allBrokenUrls, others: unarchivableLinks, complete } = extractBrokenLinks(content);
  if (!complete) {
    console.log('::error title=Web Archive check::Incomplete lychee failure list. Inspect the original report.');
    setOutput('all_archived', 'false');
    process.exit(1);
  }

  // URLs that scripts/recheck-broken-links.mjs found healthy were only
  // transiently unavailable to lychee; they are not broken.
  const recoveredFile = process.env.RECOVERED_URLS;
  const recovered = new Set(recoveredFile && existsSync(recoveredFile) ? readFileSync(recoveredFile, 'utf-8').split('\n').filter(Boolean) : []);
  const brokenUrls = allBrokenUrls.filter(url => !recovered.has(url));

  reportUnarchivableLinks(unarchivableLinks);

  if (brokenUrls.length === 0) {
    console.log('No broken URLs found in lychee output.');
    const clean = unarchivableLinks.length === 0;
    setOutput('all_archived', clean ? 'true' : 'false');
    process.exit(clean ? 0 : 1);
  }

  console.log(`Found ${brokenUrls.length} broken URL(s). Checking Web Archive...\n`);

  const withArchive = [];
  const withoutArchive = [];
  let unknown = 0;

  for (const url of brokenUrls) {
    console.log(`Checking: ${url}`);
    const result = await checkWaybackMachine(url);

    if (result.available) {
      const date = formatTimestamp(result.timestamp);
      console.log(`  ✓ Archived on ${date}: ${result.archiveUrl}`);
      withArchive.push({ url, archiveUrl: result.archiveUrl, date });
    } else if (result.available === null) {
      unknown++;
      console.log('::error title=Web Archive check::Snapshot lookup unverified. Retry the lookup before replacing the link.');
    } else {
      console.log('  ✗ Not found in Web Archive');
      withoutArchive.push(url);
    }

    // Small delay to avoid rate-limiting the Wayback API
    await new Promise(resolve => globalThis.setTimeout(resolve, 500));
  }

  console.log('\n=== Web Archive Check Summary ===\n');

  reportArchivedLinks(withArchive);
  reportUnarchivedUrls(withoutArchive);

  const allArchived = unknown === 0 && withoutArchive.length === 0 && unarchivableLinks.length === 0;
  setOutput('all_archived', allArchived ? 'true' : 'false');

  if (!allArchived) {
    console.log('\nAction required: Fix or remove the broken links listed above.');
    console.log('For links with Web Archive versions, you can replace them with the suggested archive.org URLs.');
    process.exit(1);
  } else {
    console.log('\nAll broken links have Web Archive versions. Consider replacing them with the suggested archive.org URLs.');
    process.exit(0);
  }
}

const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  main().catch(error => {
    console.error('Unexpected error:', error);
    process.exit(1);
  });
}
