import { confirmedCommand } from '../../runtime/exec-receipt.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
/**
 * Guard PR base branch changes made during an agent session.
 *
 * The solve command creates or continues work against a target base branch.
 * When --base-branch is explicit, that target is a user request, not a
 * suggestion for the agent to retarget later.
 */

import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

function normalizeBranchName(value) {
  return String(value || '').trim();
}

function commandOutput(result) {
  return [result?.stderr, result?.stdout]
    .filter(Boolean)
    .map(output => output.toString().trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function fallbackFormatAligned(icon, label, value) {
  return [icon, label, value].filter(Boolean).join(' ');
}

function stripShellTokenPunctuation(value) {
  const token = String(value || '');
  if (isCommandBoundary(token)) return token;
  return token.replace(/^(?:\(|\{|\[)+|(?:;|\)|&|\||\])+$/g, '');
}

function tokenizeShellCommand(command) {
  const tokens = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(String(command || ''))) !== null) {
    const rawToken = match[1] ?? match[2] ?? match[3] ?? '';
    const token = stripShellTokenPunctuation(rawToken);
    if (token) tokens.push(token);
  }
  return tokens;
}

function isCommandBoundary(token) {
  return token === '&&' || token === '||' || token === ';' || token === '|';
}

function isGhToken(token) {
  return token === 'gh' || token.endsWith('/gh');
}

function commandTargetsPullRequest(target, prNumber) {
  if (!prNumber || !target) return true;
  const normalizedTarget = String(target);
  const normalizedPrNumber = String(prNumber);
  return normalizedTarget === normalizedPrNumber || normalizedTarget.endsWith(`/pull/${normalizedPrNumber}`) || normalizedTarget.endsWith(`/pulls/${normalizedPrNumber}`);
}

function parseGhPrEditBaseChange(tokens, startIndex, prNumber) {
  if (tokens[startIndex + 1] !== 'pr' || tokens[startIndex + 2] !== 'edit') return null;

  let targetPullRequest = null;
  let attemptedBaseBranch = null;
  const optionsWithValues = new Set(['--repo', '-R', '--title', '--body', '--body-file', '--add-label', '--remove-label', '--add-assignee', '--remove-assignee', '--milestone', '--project']);
  for (let index = startIndex + 3; index < tokens.length; index++) {
    const token = tokens[index];
    if (isCommandBoundary(token)) break;

    if (token === '--base' || token === '-B') {
      attemptedBaseBranch = normalizeBranchName(tokens[index + 1]);
      index++;
      continue;
    }
    if (token.startsWith('--base=')) {
      attemptedBaseBranch = normalizeBranchName(token.slice('--base='.length));
      continue;
    }
    if (optionsWithValues.has(token)) {
      index++;
      continue;
    }
    if (!targetPullRequest && !token.startsWith('-')) {
      targetPullRequest = token;
    }
  }

  if (!attemptedBaseBranch || !commandTargetsPullRequest(targetPullRequest, prNumber)) return null;
  return { attemptedBaseBranch, commandKind: 'gh_pr_edit' };
}

function parseGhApiPullRequestBaseChange(tokens, startIndex, prNumber) {
  if (tokens[startIndex + 1] !== 'api') return null;

  let endpointTargetsPullRequest = false;
  let attemptedBaseBranch = null;
  for (let index = startIndex + 2; index < tokens.length; index++) {
    const token = tokens[index];
    if (isCommandBoundary(token)) break;

    if (commandTargetsPullRequest(token, prNumber) && token.includes('/pulls/')) {
      endpointTargetsPullRequest = true;
    }
    if (token === '-f' || token === '--field' || token === '-F' || token === '--raw-field') {
      const field = tokens[index + 1] || '';
      if (field.startsWith('base=')) {
        attemptedBaseBranch = normalizeBranchName(field.slice('base='.length));
      }
      index++;
      continue;
    }
    if (token.startsWith('-fbase=') || token.startsWith('--field=base=')) {
      attemptedBaseBranch = normalizeBranchName(token.split('base=').at(-1));
    }
  }

  if (!endpointTargetsPullRequest || !attemptedBaseBranch) return null;
  return { attemptedBaseBranch, commandKind: 'gh_api_pull_update' };
}

export function getExpectedPullRequestBaseBranch({ argv = {} } = {}) {
  const requestedBaseBranch = normalizeBranchName(argv?.baseBranch);
  return requestedBaseBranch || null;
}

export function detectForbiddenPullRequestBaseChangeCommand(command, { expectedBaseBranch, prNumber } = {}) {
  const normalizedExpectedBaseBranch = normalizeBranchName(expectedBaseBranch);
  if (!normalizedExpectedBaseBranch || typeof command !== 'string' || !command.trim()) return null;

  const tokens = tokenizeShellCommand(command);
  for (let index = 0; index < tokens.length; index++) {
    if (!isGhToken(tokens[index])) continue;
    const parsed = parseGhPrEditBaseChange(tokens, index, prNumber) || parseGhApiPullRequestBaseChange(tokens, index, prNumber);
    if (!parsed) continue;
    if (parsed.attemptedBaseBranch === normalizedExpectedBaseBranch) continue;
    return {
      command,
      commandKind: parsed.commandKind,
      attemptedBaseBranch: parsed.attemptedBaseBranch,
      expectedBaseBranch: normalizedExpectedBaseBranch,
      prNumber: prNumber || null,
    };
  }

  return null;
}

export function extractToolCommandTextsFromStreamEvent(event) {
  const commands = [];
  const seen = new Set();
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.command === 'string' && value.command.trim() && !seen.has(value.command)) {
      seen.add(value.command);
      commands.push(value.command);
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const child of Object.values(value)) {
      visit(child);
    }
  };
  visit(event);
  return commands;
}

export function buildPullRequestBaseBranchInterventionMessage({ prNumber, expectedBaseBranch, attemptedBaseBranch, command } = {}) {
  const expected = normalizeBranchName(expectedBaseBranch);
  const attempted = normalizeBranchName(attemptedBaseBranch);
  const pullRequestLabel = prNumber ? `PR #${prNumber}` : promptText('prompt.templates.solve-pr-base-guard.buildPullRequestBaseBranchInterventionMessage.text1');
  const attemptedText = attempted ? promptText('prompt.templates.solve-pr-base-guard.buildPullRequestBaseBranchInterventionMessage.text2', { attempted: String(attempted) }) : '';
  const commandText = command ? promptText('prompt.templates.solve-pr-base-guard.buildPullRequestBaseBranchInterventionMessage.text3', { command: String(command) }) : '';

  return promptText('prompt.templates.solve-pr-base-guard.buildPullRequestBaseBranchInterventionMessage.text4', { expected: String(expected), pullRequestLabel: String(pullRequestLabel), value3: String(pullRequestLabel), attemptedText: String(attemptedText), value5: String(expected), commandText: String(commandText) });
}

export function buildPullRequestBaseBranchMismatchMessage({ prNumber, currentBaseBranch, expectedBaseBranch, operation = 'verify' } = {}) {
  const action = operation === 'auto-merge' ? 'auto-merge' : 'continue';
  return promptText('prompt.templates.solve-pr-base-guard.buildPullRequestBaseBranchMismatchMessage.text5', { action: String(action), prNumber: String(prNumber), currentBaseBranch: String(currentBaseBranch), expectedBaseBranch: String(expectedBaseBranch), value5: String(expectedBaseBranch), value6: String(action) });
}

export async function getPullRequestBaseBranch({ owner, repo, prNumber, $, log }) {
  if (typeof $ !== 'function') {
    throw new Error('Cannot verify pull request base branch without a command runner');
  }

  const result = await ghWithRateLimitRetry(() => quietProbe($)`gh pr view ${prNumber} --repo ${owner}/${repo} --json baseRefName --jq .baseRefName`, {
    label: 'gh pr view baseRefName',
    log,
    retryTruncatedReply: true,
  });
  if (!confirmedCommand(result)) {
    const details = commandOutput(result) || 'unknown error';
    throw new Error(`Could not verify pull request base branch for #${prNumber}: ${details}`);
  }

  const baseBranch = normalizeBranchName(result.stdout);
  if (!baseBranch) {
    throw new Error(`Could not verify pull request base branch for #${prNumber}: gh returned an empty baseRefName`);
  }

  return baseBranch;
}

async function getPullRequestBranchRange({ owner, repo, prNumber, $, log }) {
  if (typeof $ !== 'function') {
    throw new Error('Cannot verify pull request branches without a command runner');
  }

  const result = await ghWithRateLimitRetry(() => quietProbe($)`gh pr view ${prNumber} --repo ${owner}/${repo} --json baseRefName,headRefName`, {
    label: 'gh pr view baseRefName,headRefName',
    log,
    retryTruncatedReply: true,
  });
  if (!confirmedCommand(result)) {
    const details = commandOutput(result) || 'unknown error';
    throw new Error(`Could not verify pull request branches for #${prNumber}: ${details}`);
  }

  let branchRange;
  try {
    branchRange = JSON.parse(String(result.stdout?.toString() || '').trim());
  } catch {
    throw new Error(`Could not verify pull request branches for #${prNumber}: gh returned invalid JSON`);
  }

  const baseBranch = typeof branchRange?.baseRefName === 'string' && normalizeBranchName(branchRange.baseRefName);
  const headBranch = typeof branchRange?.headRefName === 'string' && normalizeBranchName(branchRange.headRefName);
  if (!baseBranch || !headBranch) {
    throw new Error(`Could not verify pull request branches for #${prNumber}: gh returned an empty baseRefName or headRefName`);
  }

  return { baseBranch, headBranch };
}

function buildBaseEqualsHeadBranchMessage({ prNumber, expectedBaseBranch, currentBaseBranch }) {
  return `Invalid --base-branch '${expectedBaseBranch}' for PR #${prNumber}: it is the pull request's head branch (the source/work branch), so it cannot also be the base branch (the target branch). The pull request currently targets '${currentBaseBranch}'. Rerun with --base-branch ${currentBaseBranch} to preserve that target, choose another target branch, or omit --base-branch to keep the existing pull request target. Manual intervention is required; no pull request changes were made.`;
}

export async function ensurePullRequestBaseBranch({ owner, repo, prNumber, argv = {}, log = async () => {}, formatAligned = fallbackFormatAligned, $, onMismatch = 'restore', operation = 'verify' }) {
  const expectedBaseBranch = getExpectedPullRequestBaseBranch({ argv });
  if (!expectedBaseBranch) {
    return { checked: false, restored: false, reason: 'no_explicit_base_branch' };
  }

  if (!owner || !repo || !prNumber) {
    return { checked: false, restored: false, reason: 'missing_pull_request_context' };
  }

  const { baseBranch: currentBaseBranch, headBranch } = await getPullRequestBranchRange({ owner, repo, prNumber, $, log });
  if (currentBaseBranch === expectedBaseBranch) {
    await log(formatAligned('🎯', 'Base branch locked:', `${expectedBaseBranch} (verified)`, 2), { verbose: true });
    return {
      checked: true,
      restored: false,
      currentBaseBranch,
      expectedBaseBranch,
    };
  }

  await log(formatAligned('⚠️', 'Base branch changed:', `PR #${prNumber} targets ${currentBaseBranch}, expected ${expectedBaseBranch}`, 2), { level: 'warning' });

  if (headBranch === expectedBaseBranch) {
    throw new Error(
      buildBaseEqualsHeadBranchMessage({
        prNumber,
        expectedBaseBranch,
        currentBaseBranch,
      })
    );
  }

  if (onMismatch === 'throw' || onMismatch === 'fail') {
    throw new Error(
      buildPullRequestBaseBranchMismatchMessage({
        prNumber,
        currentBaseBranch,
        expectedBaseBranch,
        operation,
      })
    );
  }

  await log(formatAligned('🔁', 'Restoring PR base:', expectedBaseBranch, 2));

  const editResult = await ghWithRateLimitRetry(() => $`gh pr edit ${prNumber} --repo ${owner}/${repo} --base ${expectedBaseBranch}`, {
    label: 'gh pr edit base',
    log,
  });
  if (!confirmedCommand(editResult)) {
    const details = commandOutput(editResult) || 'unknown error';
    throw new Error(`Could not restore pull request #${prNumber} base branch to ${expectedBaseBranch}: ${details}`);
  }

  const { baseBranch: restoredBaseBranch } = await getPullRequestBranchRange({ owner, repo, prNumber, $, log });
  if (restoredBaseBranch !== expectedBaseBranch) {
    throw new Error(`Pull request #${prNumber} still targets ${restoredBaseBranch} after attempting to restore ${expectedBaseBranch}`);
  }

  await log(formatAligned('✅', 'Base branch restored:', `PR #${prNumber} now targets ${expectedBaseBranch}`, 2));

  return {
    checked: true,
    restored: true,
    previousBaseBranch: currentBaseBranch,
    currentBaseBranch: restoredBaseBranch,
    expectedBaseBranch,
  };
}
