#!/usr/bin/env node
import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry } from '../rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

/**
 * YouTrack to GitHub Issue Synchronization Module
 *
 * This module syncs YouTrack issues to GitHub, creating GitHub issues that:
 * - Include the YouTrack ID in the title for automatic linking
 * - Can be processed by solve.mjs normally
 * - Result in PRs that YouTrack will automatically link back
 */

// Import YouTrack functions
const youTrackLib = await import('../../../youtrack/index.mjs');
const { fetchYouTrackIssues } = youTrackLib;

// Search indexing can lag after creation. Use one complete repository
// listing per scan, including closed issues and excluding pull requests.
async function issueInventory(owner, repo, $) {
  const route = 'repos/' + owner + '/' + repo + '/issues?state=all&per_page=100';
  const result = await quietProbe($)`gh api ${route} --paginate --slurp`;
  if (!confirmedCommand(result)) throw new Error('Cannot list destination issues');
  const pages = JSON.parse(result.stdout.toString());
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error('Partial destination issue inventory');
  const issues = pages.flat().filter(row => !row.pull_request);
  const seen = new Set();
  for (const row of issues) {
    if (row.error || row.errors || !Number.isSafeInteger(row.number) || row.number < 1 || seen.has(row.number) || typeof row.title !== 'string' || !['open', 'closed'].includes(row.state) || row.html_url?.toLowerCase() !== `https://github.com/${owner}/${repo}/issues/${row.number}`.toLowerCase()) throw new Error('Invalid destination issue');
    seen.add(row.number);
  }
  return issues;
}

export async function findGitHubIssueForYouTrack(youTrackId, owner, repo, $, inventory) {
  const issues = inventory ?? (await issueInventory(owner, repo, $));
  const matches = issues.filter(row => row.title.includes('[' + youTrackId + ']') || row.title.startsWith(youTrackId + ':'));
  const open = matches.filter(row => row.state === 'open');
  if (open.length > 1) throw new Error('Multiple open GitHub issues for ' + youTrackId);
  return open[0] ?? matches[0] ?? null;
}

/**
 * Create or update GitHub issue from YouTrack issue
 * @param {Object} youTrackIssue - YouTrack issue object
 * @param {string} owner - GitHub repository owner
 * @param {string} repo - GitHub repository name
 * @param {Object} youTrackConfig - YouTrack configuration
 * @param {Object} $ - Command execution function
 * @param {Function} log - Logging function
 * @returns {Object} Created or updated GitHub issue
 */
export async function syncYouTrackIssueToGitHub(youTrackIssue, owner, repo, youTrackConfig, $, log, inventory) {
  const youTrackId = youTrackIssue.idReadable || youTrackIssue.id;
  if (!/^[\w-]+-\d+$/.test(youTrackId)) throw new Error('Invalid YouTrack issue ID');
  const youTrackUrl = youTrackIssue.url || `${youTrackConfig.url}/issue/${youTrackId}`;

  // Format title with YouTrack ID for automatic linking
  // Format: "[PROJECT-123] Original Title" or "PROJECT-123: Original Title"
  const ghTitle = await sanitizeForPublication(`[${youTrackId}] ${youTrackIssue.summary}`);

  // Build issue body with YouTrack details
  const ghBody = await sanitizeForPublication(`## YouTrack Issue

**ID:** ${youTrackId}
**Link:** ${youTrackUrl}
**Stage:** ${youTrackIssue.stage || youTrackIssue.customFields?.find(f => f.name === 'Stage')?.value?.name || 'Unknown'}

## Description

${youTrackIssue.description || 'No description provided.'}

---
*This issue is automatically synchronized from YouTrack. Any commits or PRs that reference \`${youTrackId}\` will be automatically linked in YouTrack.*

**Note:** To process this issue, ensure the 'help wanted' label exists in your repository.`);

  // Check if issue already exists
  const existingIssue = await findGitHubIssueForYouTrack(youTrackId, owner, repo, $, inventory);
  if (existingIssue?.state === 'closed') {
    await log('Skipping closed GitHub issue for ' + youTrackId);
    return null;
  }
  const hasLabel = row => row.labels?.some(label => label.name === 'help wanted');
  const matches = row => row.title === ghTitle && row.body?.replaceAll('\r\n', '\n').trim() === ghBody.replaceAll('\r\n', '\n').trim() && hasLabel(row);
  if (existingIssue && matches(existingIssue)) return existingIssue;
  let number = existingIssue?.number;
  if (existingIssue) {
    const saved = await $`gh issue edit ${number} --repo ${owner}/${repo} --title ${ghTitle} --body ${ghBody} --add-label "help wanted"`;
    if (!confirmedCommand(saved)) await log('Edit unconfirmed. Checking the destination.', { level: 'warning' });
  } else {
    const created = await $`gh issue create --repo ${owner}/${repo} --title ${ghTitle} --body ${ghBody} --label "help wanted"`;
    const url = created.stdout?.toString().trim();
    number = Number(url?.split('/').at(-1));
    if (!confirmedCommand(created) || !Number.isSafeInteger(number) || number < 1 || url.toLowerCase() !== `https://github.com/${owner}/${repo}/issues/${number}`.toLowerCase()) throw new Error('Issue creation unconfirmed for ' + youTrackId + '. Reconcile before retrying.');
  }
  const read = await quietProbe($)`gh api repos/${owner}/${repo}/issues/${number}`;
  const row = confirmedCommand(read) && JSON.parse(read.stdout.toString());
  if (!row || row.error || row.errors || row.pull_request || row.state !== 'open' || row.number !== number || row.html_url?.toLowerCase() !== `https://github.com/${owner}/${repo}/issues/${number}`.toLowerCase() || !matches(row)) throw new Error('Could not verify GitHub issue for ' + youTrackId);
  await log('Verified ' + row.html_url + ' for ' + youTrackId);
  return row;
}

/**
 * Sync all YouTrack issues to GitHub
 * @param {Object} youTrackConfig - YouTrack configuration
 * @param {string} owner - GitHub repository owner
 * @param {string} repo - GitHub repository name
 * @param {Object} $ - Command execution function
 * @param {Function} log - Logging function
 * @returns {Array} Array of GitHub issues (created or updated)
 */
export async function syncYouTrackToGitHub(youTrackConfig, owner, repo, $, log) {
  await log('\n🔄 Syncing YouTrack issues to GitHub...');
  await log(`   📍 YouTrack: ${youTrackConfig.url}`);
  await log(`   📋 Project: ${youTrackConfig.projectCode}`);
  await log(`   📌 Stage: "${youTrackConfig.stage}"`);
  await log(`   🎯 Target: ${owner}/${repo}`);

  // Fetch YouTrack issues
  const youTrackIssues = await fetchYouTrackIssues(youTrackConfig);

  if (!youTrackIssues || youTrackIssues.length === 0) {
    await log(`   ℹ️ No issues found in YouTrack with stage "${youTrackConfig.stage}"`);
    return [];
  }

  await log(`   📊 Found ${youTrackIssues.length} issue(s) to sync`);

  // Sync each issue to GitHub
  const githubIssues = [];
  const inventory = await issueInventory(owner, repo, $);
  for (const ytIssue of youTrackIssues) {
    const ghIssue = await syncYouTrackIssueToGitHub(ytIssue, owner, repo, youTrackConfig, $, log, inventory);
    if (ghIssue) {
      githubIssues.push({
        ...ghIssue,
        youtrackId: ytIssue.id,
        youtrackUrl: ytIssue.url,
      });
    }
  }

  await log(`   ✅ Sync complete: ${githubIssues.length} issues ready in GitHub`);

  return githubIssues;
}

/**
 * Convert synced GitHub issues to format expected by hive.mjs
 * @param {Array} githubIssues - Array of GitHub issues with YouTrack metadata
 * @returns {Array} Issues in hive.mjs format
 */
export function formatIssuesForHive(githubIssues) {
  return githubIssues.map(issue => ({
    number: issue.number,
    title: issue.title,
    html_url: issue.html_url,
    labels: issue.labels || [{ name: 'help wanted' }],
    youtrackId: issue.youtrackId,
    youtrackUrl: issue.youtrackUrl,
  }));
}
