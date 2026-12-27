#!/usr/bin/env node
import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { currentHost } from '../git-hosting/context.mjs';
import { getProvider } from '../git-hosting/index.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
// GitHub batch operations using GraphQL

// Check if use is already defined (when imported from solve.mjs)
// If not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}

// Import dependencies
import { log, cleanErrorMessage } from '../../lib.mjs';
import { githubLimits, timeouts } from '../config/config.mjs';
import { prClosesIssue, pullRequestClosesIssue, isAncestorPullRequest } from './linking.mjs';
import { ISSUE_ANCESTOR_FIELDS, getIssueAncestorUrls, createRestIssueOwnershipFetcher } from './issues/issue-pr-ownership.mjs';

import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry, execGhWithRetry } from './rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller. execGhWithRetry adds transient-network retry (#1756).
export { prClosesIssue };

/**
 * Extract pull requests that are linked to an issue with closing keywords.
 * Draft pull requests are still open in-progress solution drafts, so they must
 * count for /hive --skip-issues-with-prs.
 *
 * Issue #2160: reporting needs the opposite default from gating. `--skip-issues-with-prs` only
 * cares about OPEN pull requests, but the end-of-run summary must also see the ones `--auto-merge`
 * already merged, otherwise a merged solution draft is reported as "(no PR found)".
 *
 * @param {Object} issueData - GraphQL issue node with timelineItems
 * @param {number} issueNum - Issue number to check
 * @param {Function} logger - Async logger, defaults to shared log helper
 * @param {Object} [options]
 * @param {Array<string>} [options.includeStates=['OPEN']] - PR states to report
 * @param {boolean} [options.excludeAncestorPullRequests=false] - Ignore PRs belonging to native ancestors when gating work
 * @returns {Promise<Array<Object>>} Linked PRs (in the requested states) that close the issue
 */
export async function extractLinkedPullRequestsForIssue(issueData, issueNum, logger = log, { includeStates = ['OPEN'], owner = null, repo = null, excludeAncestorPullRequests = false } = {}) {
  const linkedPRs = [];
  const wantedStates = new Set(includeStates);

  for (const item of issueData.timelineItems?.nodes || []) {
    if (item?.source && wantedStates.has(item.source.state)) {
      // Check if PR actually closes this issue (has "fixes #N", "closes #N", or "resolves #N")
      const closesThisIssue = pullRequestClosesIssue(item.source, issueNum, owner, repo);

      if (closesThisIssue && excludeAncestorPullRequests && isAncestorPullRequest(item.source, getIssueAncestorUrls(issueData), owner, repo)) {
        await logger(`      ℹ️  PR #${item.source.number} belongs to an ancestor of issue #${issueNum}; keeping this sub-issue eligible`, { verbose: true });
        continue;
      }

      if (closesThisIssue) {
        linkedPRs.push({
          number: item.source.number,
          title: item.source.title,
          state: item.source.state,
          isDraft: Boolean(item.source.isDraft),
          url: item.source.url,
          // Issue #2891: lets a session pick its own PR, not a parent plan PR.
          ...(item.source.headRefName ? { headRefName: item.source.headRefName } : {}),
        });
      } else {
        // Log that we're skipping a PR that only mentions the issue
        await logger(`      ℹ️  PR #${item.source.number} mentions issue #${issueNum} but doesn't close it (no fixes/closes/resolves keyword)`, { verbose: true });
      }
    }
  }

  return linkedPRs;
}

/**
 * Batch fetch pull request information for multiple issues using GraphQL
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {Array<number>} issueNumbers - Array of issue numbers to check
 * @param {Object} [options]
 * @param {Array<string>} [options.includeStates=['OPEN']] - PR states to report in `linkedPRs`
 *   (issue #2160). `openPRCount` always counts only OPEN pull requests.
 * @param {boolean} [options.excludeAncestorPullRequests=false] - Use issue-specific ownership for hive discovery and rechecks
 * @returns {Promise<Object>} Object mapping issue numbers to their linked PRs
 */
export async function batchCheckPullRequestsForIssues(owner, repo, issueNumbers, { includeStates = ['OPEN'], excludeAncestorPullRequests = false } = {}) {
  try {
    if (!issueNumbers || issueNumbers.length === 0) {
      return {};
    }

    if (currentHost().name !== 'github') {
      const pulls = await getProvider().listPullRequests({ owner, repo, state: includeStates.length === 1 && includeStates[0] === 'OPEN' ? 'open' : 'all' });
      return Object.fromEntries(
        issueNumbers.map(number => {
          const linkedPRs = pulls.filter(pr => includeStates.includes(pr.state) && pullRequestClosesIssue(pr, number, owner, repo));
          return [number, { linkedPRs, openPRCount: linkedPRs.filter(pr => pr.state === 'OPEN').length }];
        })
      );
    }
    await log(`   🔍 Batch checking PRs for ${issueNumbers.length} issues using GraphQL...`, { verbose: true });

    // GraphQL has complexity limits, so batch in groups of 50
    const BATCH_SIZE = 50;
    const results = {};
    const ownership = createRestIssueOwnershipFetcher({ execGhWithRetry, log });

    for (let i = 0; i < issueNumbers.length; i += BATCH_SIZE) {
      const batch = issueNumbers.slice(i, i + BATCH_SIZE);

      // Build GraphQL query for this batch
      // Issue #1094: Include PR body to check for "fixes/closes/resolves #N" keywords
      // This prevents false positives from PRs that only mention issues without solving them
      const query = `
        query GetPullRequestsForIssues {
          repository(owner: "${owner}", name: "${repo}") {
            ${batch
              .map(
                num => `
            issue${num}: issue(number: ${num}) {
              number
              title
              state
              ${excludeAncestorPullRequests ? ISSUE_ANCESTOR_FIELDS : ''}
              timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
                nodes {
                  ... on CrossReferencedEvent {
                    source {
                      ... on PullRequest {
                        number
                        title
                        body
                        headRefName
                        state
                        isDraft
                        url
                      }
                    }
                  }
                }
              }
            }`
              )
              .join('\n')}
          }
        }
      `;

      try {
        // Add small delay between batches to respect rate limits
        if (i > 0) {
          await log('   ⏰ Waiting 2 seconds before next batch...', { verbose: true });
          await interruptibleDelay(timeouts.githubRepoDelay);
        }

        // Execute GraphQL query (#1756: route through execGhWithRetry for transient 5xx + rate-limit)
        const { stdout } = await execGhWithRetry(`gh api graphql -f query='${query}'`, {
          execOptions: {
            encoding: 'utf8',
            maxBuffer: githubLimits.bufferMaxSize,
            env: process.env,
          },
          label: 'gh api graphql (batch PR check)',
        });

        const data = JSON.parse(stdout);

        // Process results for this batch
        for (const issueNum of batch) {
          const issueData = data.data?.repository?.[`issue${issueNum}`];
          if (issueData) {
            // Extract linked PRs from timeline items, including draft PRs.
            // Issue #1094: Only count PRs that explicitly fix/close/resolve this issue
            // This prevents false positives from PRs that only mention issues without solving them
            // Issue #1760: Draft PRs are still active solution drafts and must block duplicate work
            const linkedPRs = await extractLinkedPullRequestsForIssue(issueData, issueNum, log, { includeStates, owner, repo, excludeAncestorPullRequests });

            results[issueNum] = {
              title: issueData.title,
              state: issueData.state,
              // Issue #2160: linkedPRs may now include merged/closed PRs for reporting, so the
              // gate count has to be derived from the open ones only.
              openPRCount: linkedPRs.filter(pr => pr.state === 'OPEN').length,
              linkedPRs: linkedPRs,
            };
          } else {
            // Issue not found or error
            results[issueNum] = {
              openPRCount: 0,
              linkedPRs: [],
              error: 'Issue not found',
            };
          }
        }

        await log(`   ✅ Batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(issueNumbers.length / BATCH_SIZE)} processed (${batch.length} issues)`, { verbose: true });
      } catch (batchError) {
        await log(`   ⚠️  GraphQL batch query failed: ${cleanErrorMessage(batchError)}`, { level: 'warning' });

        // Fall back to individual REST API calls for this batch
        await log('   🔄 Falling back to REST API for batch...', { verbose: true });

        for (const issueNum of batch) {
          try {
            // Issue #2160: return the PRs themselves, not just a count, so the end-of-run summary
            // can name a merged solution draft even when GraphQL was unavailable.
            const cmd = `gh api repos/${owner}/${repo}/issues/${issueNum}/timeline --paginate --slurp`;

            // #1756: route REST fallback through execGhWithRetry for transient 5xx + rate-limit
            const { stdout } = await execGhWithRetry(cmd, {
              execOptions: { encoding: 'utf8', env: process.env },
              label: `gh api timeline (issue #${issueNum})`,
            });
            const wantedStates = new Set(includeStates);
            const crossReferenced = JSON.parse(stdout.trim() || '[]')
              .flat()
              .filter(event => event.event === 'cross-referenced' && event.source?.issue?.pull_request)
              .map(({ source: { issue } }) => ({
                number: issue.number,
                title: issue.title,
                body: issue.body,
                state: issue.pull_request.merged_at ? 'MERGED' : issue.state.toUpperCase(),
                isDraft: Boolean(issue.draft),
                url: issue.html_url,
              }));
            const candidates = crossReferenced.filter(pr => wantedStates.has(pr.state)).filter(pr => pullRequestClosesIssue(pr, issueNum, owner, repo));
            const ancestorUrls = excludeAncestorPullRequests && candidates.length ? await ownership.getAncestors(owner, repo, issueNum) : [];
            const linkedPRs = [];
            for (const candidate of candidates) {
              const pr = ancestorUrls.length ? await ownership.getPullRequestSource(candidate) : candidate;
              if (isAncestorPullRequest(pr, ancestorUrls, owner, repo)) {
                await log(`      ℹ️  PR #${pr.number} belongs to an ancestor of issue #${issueNum}; keeping this sub-issue eligible`, { verbose: true });
                continue;
              }
              const { number, title, state, isDraft, url } = pr;
              linkedPRs.push({ number, title, state, isDraft: Boolean(isDraft), url });
            }

            results[issueNum] = {
              openPRCount: linkedPRs.filter(pr => pr.state === 'OPEN').length,
              linkedPRs,
            };
          } catch (restError) {
            results[issueNum] = {
              openPRCount: 0,
              linkedPRs: [],
              error: cleanErrorMessage(restError),
            };
          }
        }
      }
    }

    // Log summary
    const totalIssues = issueNumbers.length;
    const issuesWithPRs = Object.values(results).filter(r => r.openPRCount > 0).length;
    await log(`   📊 Batch PR check complete: ${issuesWithPRs}/${totalIssues} issues have open PRs`, { verbose: true });

    return results;
  } catch (error) {
    await log(`   ❌ Batch PR check failed: ${cleanErrorMessage(error)}`, { level: 'error' });
    return {};
  }
}

/**
 * Batch check if repositories are archived using GraphQL
 * This is more efficient than checking each repository individually
 * @param {Array<{owner: string, name: string}>} repositories - Array of repository objects with owner and name
 * @returns {Promise<Object>} Object mapping "owner/repo" to isArchived boolean
 */
export async function batchCheckArchivedRepositories(repositories) {
  try {
    if (!repositories || repositories.length === 0) {
      return {};
    }

    if (currentHost().name !== 'github') {
      const archived = {};
      const provider = getProvider();
      for (const { owner, name } of repositories) archived[`${owner}/${name}`] = await provider.isRepositoryArchived({ owner, repo: name });
      return archived;
    }
    await log(`   🔍 Batch checking archived status for ${repositories.length} repositories...`, { verbose: true });

    // GraphQL has complexity limits, so batch in groups of 50
    const BATCH_SIZE = 50;
    const results = {};

    for (let i = 0; i < repositories.length; i += BATCH_SIZE) {
      const batch = repositories.slice(i, i + BATCH_SIZE);

      // Build GraphQL query for this batch
      const queryFields = batch
        .map(
          (repo, index) => `
        repo${index}: repository(owner: "${repo.owner}", name: "${repo.name}") {
          nameWithOwner
          isArchived
        }`
        )
        .join('\n');

      const query = `
        query CheckArchivedStatus {
          ${queryFields}
        }
      `;

      try {
        // Add small delay between batches to respect rate limits
        if (i > 0) {
          await log('   ⏰ Waiting 2 seconds before next batch...', { verbose: true });
          await interruptibleDelay(timeouts.githubRepoDelay);
        }

        // Execute GraphQL query (#1756: route through execGhWithRetry for transient 5xx + rate-limit)
        const { stdout } = await execGhWithRetry(`gh api graphql -f query='${query}'`, {
          execOptions: {
            encoding: 'utf8',
            maxBuffer: githubLimits.bufferMaxSize,
            env: process.env,
          },
          label: 'gh api graphql (batch archived check)',
        });

        const data = JSON.parse(stdout);

        // Process results for this batch
        batch.forEach((repo, index) => {
          const repoData = data.data?.[`repo${index}`];
          if (repoData) {
            const repoKey = `${repo.owner}/${repo.name}`;
            results[repoKey] = repoData.isArchived;
          }
        });

        await log(`   ✅ Batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(repositories.length / BATCH_SIZE)} processed (${batch.length} repositories)`, { verbose: true });
      } catch (batchError) {
        await log(`   ⚠️  GraphQL batch query failed: ${cleanErrorMessage(batchError)}`, { level: 'warning' });

        // Fall back to individual REST API calls for this batch
        await log('   🔄 Falling back to REST API for batch...', { verbose: true });

        for (const repo of batch) {
          try {
            const cmd = `gh api repos/${repo.owner}/${repo.name} --jq .archived`;

            // #1756: route REST fallback through execGhWithRetry for transient 5xx + rate-limit
            const { stdout } = await execGhWithRetry(cmd, {
              execOptions: { encoding: 'utf8', env: process.env },
              label: `gh api repos (${repo.owner}/${repo.name})`,
            });
            const isArchived = stdout.trim() === 'true';

            const repoKey = `${repo.owner}/${repo.name}`;
            results[repoKey] = isArchived;
          } catch {
            // If we can't check, assume it's not archived (safer to include than exclude)
            const repoKey = `${repo.owner}/${repo.name}`;
            results[repoKey] = false;
            await log(`   ⚠️  Could not check ${repoKey}, assuming not archived`, { verbose: true });
          }
        }
      }
    }

    // Log summary
    const archivedCount = Object.values(results).filter(isArchived => isArchived).length;
    await log(`   📊 Batch archived check complete: ${archivedCount}/${repositories.length} repositories are archived`, { verbose: true });

    return results;
  } catch (error) {
    await log(`   ❌ Batch archived check failed: ${cleanErrorMessage(error)}`, { level: 'error' });
    return {};
  }
}

// Export all functions as default object too
export default {
  prClosesIssue,
  extractLinkedPullRequestsForIssue,
  batchCheckPullRequestsForIssues,
  batchCheckArchivedRepositories,
};
