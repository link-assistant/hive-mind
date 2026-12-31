#!/usr/bin/env node
import { repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Contributing Guidelines Detection and Fetching
 * Handles finding and fetching contributing guidelines from repositories
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}

const { $: __rawDollar$ } = await use('command-stream');
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
const $ = wrapDollarWithGhRetry(__rawDollar$);
import { isApprovalRequired, splitRunsByRelevance } from '../../../ci-state/lib/states.mjs';
import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { workflowRunsForRef } from '../../../ci-state/lib/provider.mjs';
import { githubLimits } from '../../config/config.mjs';
const { QUIET_PROBE } = await import('../../runtime/quiet-probe.mjs'); // issue #2135: keep large read-only probe payloads out of the attached log
/**
 * Common paths where contributing guidelines might be found
 */
const CONTRIBUTING_PATHS = ['CONTRIBUTING.md', 'CONTRIBUTING', 'docs/CONTRIBUTING.md', 'docs/contributing.md', '.github/CONTRIBUTING.md', 'CONTRIBUTE.md', 'docs/contribute.md'];

/**
 * Common documentation URLs patterns
 */
const DOCS_PATTERNS = ['readthedocs.io', 'github.io', '/docs/', '/documentation/'];

/**
 * Detect contributing guidelines in a repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {Promise<Object>} Object with guidelines info {found: boolean, path: string, url: string, content: string}
 */
export async function detectContributingGuidelines(owner, repo) {
  const result = {
    found: false,
    path: null,
    url: null,
    content: null,
    docsUrl: null,
  };

  // Try to find CONTRIBUTING file in the repo
  for (const path of CONTRIBUTING_PATHS) {
    try {
      // Issue #2135: `mirror: false` - the answer is the file's whole content,
      // base64-encoded, and it is decoded into `result.content` below rather
      // than read from the log.
      //
      // `.raw()` used to be called on this result: `$` is wrapped by
      // `wrapDollarWithGhRetry`, which returns a plain promise for `gh`
      // commands, so `.raw()` threw a TypeError that the `catch` below
      // swallowed - every repository looked as if it had no contributing
      // guidelines. The command-stream result fields are read directly instead.
      const checkResult = await $(QUIET_PROBE)`gh api repos/${owner}/${repo}/contents/${path} 2>/dev/null`;
      const checkText = checkResult.stdout?.toString() ? checkResult.stdout.toString().trim() : '';
      if (confirmedCommand(checkResult) && checkText) {
        result.found = true;
        result.path = path;
        result.url = `${hostingRepositoryUrl(owner, repo)}/blob/main/${path}`;

        // Try to get the content from the response
        try {
          const data = JSON.parse(checkText);
          if (data.content) {
            // Decode base64 content
            result.content = Buffer.from(data.content, 'base64').toString('utf-8');
          }
        } catch {
          // Content parse failed, but we know the file exists
        }

        break;
      }
    } catch {
      // File doesn't exist, try next path
    }
  }

  // Try to find docs URL in README
  if (!result.found) {
    try {
      // Issue #2135: `mirror: false`, and the same `.raw()` fix as above.
      const readme = await $(QUIET_PROBE)`gh api repos/${owner}/${repo}/readme 2>/dev/null`;
      const readmeText = readme.stdout?.toString() ? readme.stdout.toString().trim() : '';
      if (confirmedCommand(readme) && readmeText) {
        const readmeData = JSON.parse(readmeText);
        const readmeContent = Buffer.from(readmeData.content, 'base64').toString('utf-8');

        // Look for contributing documentation URL
        const contributingMatch = readmeContent.match(/https?:\/\/[^\s)]+contributing[^\s)]*/gi);
        if (contributingMatch && contributingMatch[0]) {
          result.found = true;
          result.docsUrl = contributingMatch[0];
        }

        // Look for general docs URL that might contain contributing info
        if (!result.found) {
          for (const pattern of DOCS_PATTERNS) {
            const docsMatch = readmeContent.match(new RegExp(`https?:\\/\\/[^\\s\\)]*${pattern}[^\\s\\)]*`, 'gi'));
            if (docsMatch && docsMatch[0]) {
              result.found = true;
              result.docsUrl = docsMatch[0];
              // Try to construct a contributing URL from the docs URL
              const baseUrl = docsMatch[0].replace(/\/$/, '');
              result.url = `${baseUrl}/contributing.html`;
              break;
            }
          }
        }
      }
    } catch {
      // README fetch failed
    }
  }

  return result;
}

/**
 * Extract CI/CD requirements from contributing guidelines
 * @param {string} content - Contributing guidelines content
 * @returns {Object} Extracted requirements {linters: [], testCommands: [], styleGuide: []}
 */
export function extractCIRequirements(content) {
  const requirements = {
    linters: [],
    testCommands: [],
    styleGuide: [],
    preCommitChecks: [],
  };

  if (!content) return requirements;

  const lowerContent = content.toLowerCase();

  // Detect linters
  if (lowerContent.includes('ruff')) {
    requirements.linters.push({ name: 'ruff', command: 'ruff check .' });
  }
  if (lowerContent.includes('eslint')) {
    requirements.linters.push({ name: 'eslint', command: 'npm run lint' });
  }
  if (lowerContent.includes('pylint')) {
    requirements.linters.push({ name: 'pylint', command: 'pylint .' });
  }
  if (lowerContent.includes('flake8')) {
    requirements.linters.push({ name: 'flake8', command: 'flake8 .' });
  }
  if (lowerContent.includes('mypy')) {
    requirements.linters.push({ name: 'mypy', command: 'mypy .' });
  }

  // Detect test commands
  if (lowerContent.includes('pytest')) {
    requirements.testCommands.push({ name: 'pytest', command: 'pytest' });
  }
  if (lowerContent.includes('nox')) {
    requirements.testCommands.push({ name: 'nox', command: 'nox' });
  }
  if (lowerContent.includes('npm test')) {
    requirements.testCommands.push({ name: 'npm test', command: 'npm test' });
  }
  if (lowerContent.includes('cargo test')) {
    requirements.testCommands.push({ name: 'cargo test', command: 'cargo test' });
  }

  // Extract line length requirements
  const lineLengthMatch = content.match(/(\d+)\s+character[s]?\s+line\s+limit/i);
  if (lineLengthMatch) {
    requirements.styleGuide.push(`Maximum line length: ${lineLengthMatch[1]} characters`);
  }

  // Extract pre-commit requirements
  if (lowerContent.includes('pre-commit')) {
    requirements.preCommitChecks.push('pre-commit hooks are required');
  }

  return requirements;
}

/**
 * Build contributing guidelines section for CLAUDE.md
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {Promise<string>} Formatted contributing guidelines section
 */
export async function buildContributingSection(owner, repo) {
  const guidelines = await detectContributingGuidelines(owner, repo);

  if (!guidelines.found) {
    return '';
  }

  const lines = [];
  lines.push('');
  lines.push('## Contributing Guidelines');

  if (guidelines.url) {
    lines.push(`📋 Contributing Guide: ${guidelines.url}`);
  }

  if (guidelines.docsUrl) {
    lines.push(`📚 Documentation: ${guidelines.docsUrl}`);
  }

  // Extract and display CI requirements
  if (guidelines.content) {
    const requirements = extractCIRequirements(guidelines.content);

    if (requirements.linters.length > 0 || requirements.testCommands.length > 0) {
      lines.push('');
      lines.push('### Required Checks Before Committing:');

      if (requirements.linters.length > 0) {
        lines.push('');
        lines.push('**Linting:**');
        requirements.linters.forEach(linter => {
          lines.push(`- \`${linter.command}\``);
        });
      }

      if (requirements.testCommands.length > 0) {
        lines.push('');
        lines.push('**Testing:**');
        requirements.testCommands.forEach(test => {
          lines.push(`- \`${test.command}\``);
        });
      }

      if (requirements.styleGuide.length > 0) {
        lines.push('');
        lines.push('**Style Guide:**');
        requirements.styleGuide.forEach(rule => {
          lines.push(`- ${rule}`);
        });
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Check whether the CI of a pull request's HEAD commit waits for a maintainer's approval.
 *
 * Issue #4258: this used to read the 5 newest runs of the whole repository
 * (`gh run list --limit 5`), so it answered for unrelated branches, missed the
 * PR's runs once 5 newer ones existed, and only knew `action_required` as a
 * conclusion. It now reads every run of the HEAD commit and classifies it with
 * the shared CI-state module (`action_required` as status or conclusion,
 * out-of-band dispatch/schedule runs ignored).
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {Object} [options]
 * @param {string} [options.sha] - HEAD commit SHA
 * @param {number} [options.prNumber] - pull request number, used to resolve the HEAD SHA when `sha` is missing
 * @param {Function} [options.listRuns] - `(owner, repo, sha) => runs` (tests)
 * @param {Function} [options.resolveHeadSha] - `(owner, repo, prNumber) => sha` (tests)
 * @returns {Promise<{hasApprovalRequired: boolean, runs: Array, totalRuns?: number, sha?: string|null, error?: string}>}
 */
export async function checkWorkflowApprovalStatus(owner, repo, { sha = null, prNumber = null, listRuns = listCommitRuns, resolveHeadSha = resolvePullRequestHeadSha } = {}) {
  try {
    const headSha = sha || (prNumber != null ? await resolveHeadSha(owner, repo, prNumber) : null);
    if (!headSha) return { hasApprovalRequired: false, runs: [], totalRuns: 0, sha: null, error: 'the HEAD commit SHA (or a pull request number) is required' };
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) throw new Error('Invalid HEAD commit SHA');
    const runs = await listRuns(owner, repo, headSha);
    if (!Array.isArray(runs) || runs.some(run => !run?.name || !run.status || (run.head_sha != null && run.head_sha !== headSha))) throw new Error('Incomplete or stale workflow run list');
    const { relevant } = splitRunsByRelevance(runs);
    const approvalRequiredRuns = relevant.filter(isApprovalRequired);
    return {
      hasApprovalRequired: approvalRequiredRuns.length > 0,
      runs: approvalRequiredRuns,
      totalRuns: relevant.length,
      sha: headSha,
    };
  } catch (err) {
    return { hasApprovalRequired: false, runs: [], error: err.message };
  }
}

async function resolvePullRequestHeadSha(owner, repo, prNumber) {
  const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(githubLimits.execTimeoutMs) })`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq .head.sha`;
  if (!confirmedCommand(result)) throw new Error(`could not read pull request #${prNumber}: ${result.stderr?.toString().trim() ?? ''}`);
  return result.stdout?.toString().trim() || null;
}

async function listCommitRuns(owner, repo, sha) {
  const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(githubLimits.execTimeoutMs) })`gh api repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100 --paginate --slurp`;
  if (!confirmedCommand(result)) throw new Error(`could not list workflow runs of ${sha}: ${result.stderr?.toString().trim() ?? ''}`);
  return workflowRunsForRef(JSON.parse(result.stdout.toString()), { sha }).map(run => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion, event: run.event, html_url: run.html_url, checkSuiteId: run.check_suite_id ?? null }));
}
