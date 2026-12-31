import { setImmediate as yieldToBot } from 'node:timers/promises';
import { networkFailure, responseEvidence } from '../network/policy.mjs';
import { isTerminalGitHubEntityError } from './terminal-state.mjs';
import { currentHost, issueUrlFor, pullUrlFor } from '../git-hosting/context.mjs';
import { getProvider } from '../git-hosting/index.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
/**
 * GitHub entity existence validation for /solve command.
 * Extracted from lib/github/index.mjs to keep files under 1500 line limit.
 * @see https://github.com/link-assistant/hive-mind/issues/1552
 */
if (typeof globalThis.use === 'undefined') await ensureUseM();
import { wrapDollarWithGhRetry } from './rate-limit.mjs';
const { $: rawDollar } = await use('command-stream');
const $ = wrapDollarWithGhRetry(rawDollar);
import { ghCmdRetry } from '../../lib.mjs';
import { ghPrView, ghIssueView } from './index.mjs';
import { QUIET_PROBE } from '../runtime/quiet-probe.mjs';

// Issue #3278: the /solve pre-checks run in the bot; each `gh api` attempt is
// bounded so a stalled request fails the attempt instead of hanging the command.
const GH_QUERY_TIMEOUT_MS = 60_000;

/**
 * Compute the Levenshtein edit distance between two strings.
 * Used to suggest the closest existing branch name when a requested base
 * branch is not found (issue #1959 — typos like an extra trailing character).
 *
 * @param {string} a - First string
 * @param {string} b - Second string
 * @returns {number} The minimum number of single-character edits
 */
export function levenshteinDistance(a, b) {
  a = String(a);
  b = String(b);
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  // Single-row dynamic programming to keep memory at O(min(len)).
  let previousRow = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const currentRow = [i + 1];
    for (let j = 0; j < b.length; j++) {
      const insertCost = currentRow[j] + 1;
      const deleteCost = previousRow[j + 1] + 1;
      const replaceCost = previousRow[j] + (a[i] === b[j] ? 0 : 1);
      currentRow.push(Math.min(insertCost, deleteCost, replaceCost));
    }
    previousRow = currentRow;
  }
  return previousRow[b.length];
}

/**
 * Find the closest matching branch name to a (likely mistyped) target.
 * Returns the nearest candidate only when it is close enough to be a plausible
 * typo, so we never suggest an unrelated branch.
 *
 * @param {string} target - The requested (not found) branch name
 * @param {string[]} candidates - Existing branch names to compare against
 * @returns {string|null} The closest branch name, or null if none is close enough
 */
export function findClosestBranchName(target, candidates) {
  if (!target || !Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }
  // Allow a larger edit budget for longer names, but cap it so unrelated
  // branches are never suggested (e.g. a 1-char typo on a 23-char branch).
  const maxDistance = Math.max(2, Math.floor(target.length * 0.34));
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    if (!candidate || candidate === target) continue;
    const distance = levenshteinDistance(target, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return bestDistance <= maxDistance ? best : null;
}

// Suggestions run on Telegram's admission path. Keep the current winner
// first to preserve ties and yield between bounded edit-distance batches.
async function branchSuggestion(target, text) {
  if (!target || target.length > 1024) return null;
  let batch = [],
    cells = 0;
  for (const [line] of text.matchAll(/[^\n]+/g)) {
    const candidate = line.trim();
    if (candidate.length > 1024) return null;
    batch.push(candidate);
    cells += target.length * candidate.length;
    if (batch.length >= 128 || cells >= 65536) {
      batch = [findClosestBranchName(target, batch)];
      cells = 0;
      await yieldToBot();
    }
  }
  return findClosestBranchName(target, batch);
}

// A partial stdout can contain arbitrary issue text. Prefer CLI diagnostics
// and never search a successful response for error strings.
function probeFailure(result) {
  if (result?.code === 0) return 'invalid-response';
  const text = result?.stderr?.toString().trim() || result?.message || result?.output || result?.stdout?.toString() || '';
  const error = { message: text, code: result?.code, status: result?.status, response: result?.response, name: result?.name };
  const cause = networkFailure(error, { cli: true }).code;
  const { status } = responseEvidence(error);
  if (status === 410) return 'gone';
  if (status === 404) return 'inaccessible';
  if (cause === 'unknown' && isTerminalGitHubEntityError(text)) return 'inaccessible';
  return cause;
}

const unavailable = cause => cause === 'inaccessible' || cause === 'gone';

async function readProbe(read, matches) {
  try {
    const result = await read();
    if (result.code === 0 && matches(result)) return { result };
    return { cause: probeFailure(result) };
  } catch (error) {
    return { cause: probeFailure(error) };
  }
}

/**
 * Check whether a branch exists in the given repository using the GitHub API.
 * Works without cloning the repo, so it can run during early validation
 * (before the heavy clone/spawn work) for both the CLI and the Telegram bot.
 *
 * @param {Object} options
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {string} options.baseBranch - Branch name to check
 * @param {boolean} [options.verbose=false] - Verbose logging
 * @returns {Promise<{exists: boolean, indeterminate?: boolean}>}
 *   - exists: true if the branch is present (or the check was inconclusive — fail open)
 *   - indeterminate: true when a non-404 error prevented a definitive answer
 */
export async function checkBaseBranchExists({ owner, repo, baseBranch, verbose = false }, { retry = ghCmdRetry } = {}) {
  const { cause } = await readProbe(
    () => retry(() => $({ ...QUIET_PROBE, signal: AbortSignal.timeout(GH_QUERY_TIMEOUT_MS) })`gh api repos/${owner}/${repo}/branches/${encodeURIComponent(baseBranch)} --jq .name`, { retryTruncatedReply: true, label: `check branch ${baseBranch}` }),
    result => result.stdout?.toString().trim() === baseBranch
  );
  if (!cause) return { exists: true };
  if (verbose) console.log(`[VERBOSE] Entity check: branch lookup returned ${cause}`);
  if (unavailable(cause)) return { exists: false, cause };
  return { exists: true, indeterminate: true, cause };
}

/**
 * Build a user-facing error message for a missing base branch, optionally
 * including a "did you mean" suggestion derived from the repo's branches.
 *
 * @param {Object} options
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {string} options.baseBranch
 * @param {boolean} [options.verbose=false]
 * @returns {Promise<string>} The formatted error message
 */
export async function buildMissingBaseBranchErrorMessage({ owner, repo, baseBranch, verbose = false }, { retry = ghCmdRetry } = {}) {
  let suggestion = '';
  try {
    // Issue #2135: `mirror: false`. Only the closest name is reported (below),
    // yet the raw answer is every branch in the repository. Issue #4221: bounded
    // like the other pre-checks, since the bot runs this for a missing --base-branch.
    const listResult = await retry(() => $({ ...QUIET_PROBE, signal: AbortSignal.timeout(GH_QUERY_TIMEOUT_MS) })`gh api repos/${owner}/${repo}/branches --paginate --jq .[].name`, { retryTruncatedReply: true, label: `list branches ${owner}/${repo}` });
    if (listResult.code === 0) {
      const closest = await branchSuggestion(baseBranch, listResult.stdout.toString());
      if (closest) {
        suggestion = `\n\n💡 Did you mean '${closest}'? (closest existing branch)`;
      }
    }
  } catch (e) {
    verbose && console.log(`[VERBOSE] Entity check: Branch suggestions unavailable (${probeFailure(e)})`);
  }
  const listCmd = `gh api repos/${owner}/${repo}/branches --paginate --jq .[].name`;
  return `Base branch '${baseBranch}' is missing or inaccessible in ${owner}/${repo}.${suggestion}\n\n💡 Please check:\n• The branch name is spelled correctly\n• The branch has not been deleted or renamed\n• Omit --base-branch to use the repository's default branch\n• List existing branches: ${listCmd}`;
}

/**
 * Validate existence of GitHub entities (user/org, repository, base branch, issue/PR)
 * before executing a command. Checks each level in order, failing fast at the first
 * missing entity: user/org → repository → base branch → issue/PR.
 *
 * When autoAcceptInvite is enabled, invitations should be accepted BEFORE calling this function,
 * so that newly-accepted repos/orgs are visible to the API checks.
 *
 * @param {Object} options - Validation options
 * @param {string} options.owner - Repository owner (user or organization login)
 * @param {string} options.repo - Repository name
 * @param {number|string} [options.number] - Issue or PR number (if applicable)
 * @param {string} [options.type] - URL type: 'issue' or 'pull'
 * @param {string} [options.baseBranch] - Custom base branch (from --base-branch/--target-branch).
 *   When provided, its existence is verified up-front so a typo fails fast with a clear
 *   message instead of an opaque "Branch operation failed" after cloning (issue #1959).
 * @param {boolean} [options.verbose=false] - Whether verbose logging is enabled
 * @param {boolean} [options.autoAcceptInvite=false] - Whether the caller already passed
 *   `--auto-accept-invite`. When true, the repo-404 message omits the suggestion to
 *   use that flag, since it would not be actionable (issue #1692).
 * @returns {Promise<{valid: boolean, error?: string, level?: string, details?: string}>}
 *   - valid: true if admission can proceed. indeterminate marks unverified probes.
 *   - error: user-facing error message (when valid=false)
 *   - level: which entity level failed ('user', 'repo', 'branch', 'issue', 'pull')
 *   - details: additional context for verbose logging
 */
export async function validateGitHubEntityExistence({ provider = currentHost().name, owner, repo, number, type, baseBranch, verbose = false, autoAcceptInvite = false }, { retry = ghCmdRetry, issueView = ghIssueView, prView = ghPrView, getService = getProvider } = {}) {
  if (provider !== 'github') {
    const service = getService(provider);
    let level = 'repo';
    try {
      await service.getRepository({ owner, repo });
      if (baseBranch) {
        level = 'branch';
        await service.getBranch({ owner, repo, branch: baseBranch });
      }
      if (type === 'pull' || type === 'issue') {
        level = type;
        const data = await service.getEntity({ owner, repo, type, number });
        if (type === 'pull') return { valid: true, resolvedIssueUrl: await (await import('./issues/pull-request-issue-url.mjs')).lookupPullRequestIssue({ provider, owner, repo, number }, data) };
      }
      return { valid: true };
    } catch (error) {
      const cause = probeFailure(error);
      return { valid: false, level, cause, error: `Cannot access ${service.getProviderInfo().displayName} ${level} in ${owner}/${repo} (${cause}).` };
    }
  }
  // Preserve the advisory preflight contract for failures that the actual
  // solve operation can resolve. Do not represent those probes as verified.
  const failures = [];
  function record(level, cause) {
    failures.push({ level, cause });
    if (verbose) console.log(`[VERBOSE] Entity check: ${level} lookup returned ${cause}`);
  }
  const accepted = () => (failures.length ? { valid: true, indeterminate: true, failures } : { valid: true });
  const nameMatches = expected => result => result.stdout?.toString().trim().toLowerCase() === expected.toLowerCase();
  const user = await readProbe(() => retry(() => $({ ...QUIET_PROBE, signal: AbortSignal.timeout(GH_QUERY_TIMEOUT_MS) })`gh api users/${owner} --jq .login`, { retryTruncatedReply: true, label: `check user ${owner}` }), nameMatches(owner));
  if (unavailable(user.cause))
    return {
      valid: false,
      level: 'user',
      cause: user.cause,
      error: `GitHub user or organization '${owner}' is missing or inaccessible. Check the spelling and whether the account has been deleted or renamed.`,
    };
  if (user.cause) record('user', user.cause);

  const repository = await readProbe(() => retry(() => $({ ...QUIET_PROBE, signal: AbortSignal.timeout(GH_QUERY_TIMEOUT_MS) })`gh api repos/${owner}/${repo} --jq .full_name`, { retryTruncatedReply: true, label: `check repo ${owner}/${repo}` }), nameMatches(`${owner}/${repo}`));
  if (unavailable(repository.cause)) {
    const bullets = ['• Repository may be private — ensure the bot has been granted access', '• The repository name is spelled correctly', '• The repository has not been deleted, transferred, or never existed'];
    if (!autoAcceptInvite) {
      bullets.push('• If Hive Mind bot was recently invited, try using --auto-accept-invite to accept pending invitations');
    }
    return {
      valid: false,
      error: `Repository '${owner}/${repo}' is not accessible.\n\n💡 Please check:\n${bullets.join('\n')}`,
      level: 'repo',
      cause: repository.cause,
    };
  }
  if (repository.cause) record('repo', repository.cause);

  if (baseBranch) {
    const branch = await checkBaseBranchExists({ owner, repo, baseBranch, verbose }, { retry });
    if (!branch.exists)
      return {
        valid: false,
        level: 'branch',
        cause: branch.cause,
        error: await buildMissingBaseBranchErrorMessage({ owner, repo, baseBranch, verbose }, { retry }),
      };
    if (branch.indeterminate) record('branch', branch.cause);
  }

  if (!number) return accepted();
  const pull = type === 'pull';
  const level = pull ? 'pull' : 'issue';
  const read = (asPull, fields) =>
    readProbe(
      () => (asPull ? prView({ prNumber: number, owner, repo, jsonFields: fields }) : issueView({ issueNumber: number, owner, repo, jsonFields: fields })),
      ({ data }) => data?.number === Number(number) && (fields === 'number,title' ? typeof data.title === 'string' : typeof data.state === 'string' && (typeof data.body === 'string' || data.body === null))
    );
  const { result, cause } = await read(pull, pull ? 'number,state,body' : 'number,title');
  if (!cause) {
    if (pull) {
      try {
        const resolvedIssueUrl = await (await import('./issues/pull-request-issue-url.mjs')).lookupPullRequestIssue({ provider, owner, repo, number }, result.data);
        return { ...accepted(), resolvedIssueUrl };
      } catch (error) {
        record('linked-issue', probeFailure(error));
      }
    }
    return accepted();
  }
  if (!unavailable(cause)) {
    record(level, cause);
    return accepted();
  }
  const label = pull ? 'Pull request' : 'Issue';
  if (cause === 'gone') return { valid: false, level, cause, error: `${label} #${number} in ${owner}/${repo} is no longer available (HTTP 410).` };
  const alternate = await read(!pull, 'number,title');
  const suggestion = alternate.result ? `\n\n💡 However, ${pull ? 'Issue' : 'Pull Request'} #${number} exists: "${alternate.result.data.title}"\n   Did you mean ${(pull ? issueUrlFor : pullUrlFor)(owner, repo, number)}?` : '';
  if (verbose && alternate.cause) console.log(`[VERBOSE] Entity check: alternative lookup returned ${alternate.cause}`);
  return { valid: false, level, cause, error: `${label} #${number} is missing or inaccessible in ${owner}/${repo}.${suggestion}\n\n💡 Check the number, access permissions and whether the target was deleted or transferred.` };
}
