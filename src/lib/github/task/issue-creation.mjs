import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import os from 'os';
import path from 'path';
import { routeRunner } from '../../git-hosting/routing.mjs';
import { runCommand } from '../fix/github.mjs';
import { parseCreatedTaskIssueOutput, withRepository, taskCommandFailure, readIssueJson, issueRows, listIssueRows } from './issue-receipts.mjs';
export { parseCreatedTaskIssueOutput };
import { promises as fs } from 'fs';
import { parseGitHubUrl } from '../index.mjs';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { sanitizeForPublication, writeSanitizedPublicationFile } from '../../logging/sanitize/token-sanitization.mjs';

export const TASK_ISSUE_TITLE_MAX_LENGTH = 256;

function normalizeNewlines(value) {
  return String(value || '').replace(/\r\n?/g, '\n');
}

function cleanRepositoryCandidate(value) {
  return String(value || '')
    .trim()
    .replace(/^[<([{]+/, '')
    .replace(/[>\])}.,;:]+$/, '');
}

export function stripTaskCommandPrefix(text) {
  const value = normalizeNewlines(text).trimStart();
  return value.replace(/^\/(?:task|split)(?:@\S+)?(?:[ \t]+|\n|$)/i, '').trim();
}

export function resolveTaskIssueCreationInput({ commandText = '', replyText = '' } = {}) {
  const inlineText = stripTaskCommandPrefix(commandText);
  const reply = normalizeNewlines(replyText).trim();
  // When replying to a message, the inline command and the replied-to message
  // are complementary: one often carries the repository URL while the other
  // carries the issue text (issue #1916). Combine both so neither part is lost.
  // Inline text comes first so it takes precedence for title/body ordering.
  if (inlineText && reply) return `${inlineText}\n${reply}`;
  return inlineText || reply;
}

export function parseTaskRepository(value) {
  const candidate = cleanRepositoryCandidate(value);
  const parsed = parseGitHubUrl(candidate);
  if (!parsed.valid || parsed.type !== 'repo') return null;
  return {
    owner: parsed.owner,
    repo: parsed.repo,
    fullName: `${parsed.owner}/${parsed.repo}`,
    url: parsed.canonical || parsed.normalized,
  };
}

function parseRepositoryDirective(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('--repository')) return { matched: false };

  const match = trimmed.match(/^--repository(?:=(\S+)|\s+(\S+))$/);
  if (!match) {
    return {
      matched: true,
      error: 'Invalid --repository syntax. Use --repository <repository-url>.',
    };
  }

  const repository = parseTaskRepository(match[1] || match[2]);
  if (!repository) {
    return {
      matched: true,
      error: '--repository must point to a GitHub, GitLab or Bitbucket repository URL.',
    };
  }

  return { matched: true, repository };
}

function parseRepositoryLine(line) {
  const trimmed = line.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  return parseTaskRepository(trimmed);
}

function setRepository(currentRepository, nextRepository) {
  if (!nextRepository) return { repository: currentRepository };
  if (currentRepository) {
    // The same repository may legitimately appear in both the inline command
    // and the replied-to message once they are combined (issue #1916). Treat
    // identical repositories as a no-op and only reject genuine conflicts.
    if (currentRepository.url === nextRepository.url) {
      return { repository: currentRepository };
    }
    return {
      repository: currentRepository,
      error: 'Only one repository may be provided. Include its host in the URL.',
    };
  }
  return { repository: nextRepository };
}

export function buildTaskIssueTitle(issueText, maxLength = TASK_ISSUE_TITLE_MAX_LENGTH) {
  const firstLine = normalizeNewlines(issueText).trim().split('\n')[0]?.trim() || 'New task';
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

export function parseTaskIssueCreationInput(input) {
  const normalized = normalizeNewlines(input).trim();
  if (!normalized) {
    return { valid: false, error: 'Missing repository and issue text.' };
  }

  const lines = normalized.split('\n');
  let repository = null;
  let bodyLines = [];

  for (const line of lines) {
    const directive = parseRepositoryDirective(line);
    if (!directive.matched) {
      bodyLines.push(line);
      continue;
    }
    if (directive.error) return { valid: false, error: directive.error };
    const next = setRepository(repository, directive.repository);
    if (next.error) return { valid: false, error: next.error };
    repository = next.repository;
  }

  if (!repository) {
    bodyLines = [];
    for (const line of lines) {
      const lineRepository = parseRepositoryLine(line);
      if (!lineRepository) {
        bodyLines.push(line);
        continue;
      }
      const next = setRepository(repository, lineRepository);
      if (next.error) return { valid: false, error: next.error };
      repository = next.repository;
    }
  }

  if (!repository) {
    return {
      valid: false,
      error: 'Missing repository URL. Provide it on its own line or with --repository <repository-url>.',
    };
  }

  const issueText = bodyLines.join('\n').trim();
  if (!issueText) {
    return { valid: false, error: 'Missing issue text.' };
  }

  return {
    valid: true,
    repository,
    issueText,
    title: buildTaskIssueTitle(issueText),
  };
}

export function buildCreateIssueArgs({ repository, title, bodyFile, issueType = null, labels = [] }) {
  const args = ['issue', 'create', '--repo', repository.fullName, '--title', title, '--body-file', bodyFile];
  if (issueType) args.push('--type', issueType);
  for (const label of labels) args.push('--label', label);
  return args;
}

function commandOutputText(result) {
  return String(result?.stderr ?? '').trim();
}

function repositoryOwnerAndName(repository) {
  if (repository?.owner && repository?.repo) return { owner: repository.owner, repo: repository.repo };
  const [owner, repo] = String(repository?.fullName || '').split('/');
  return { owner, repo };
}

export const REPOSITORY_ISSUE_TYPES_QUERY = 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { issueTypes(first: 100) { nodes { name } } } }';

/**
 * List the issue types a repository accepts, or `null` when that cannot be
 * determined (old `gh`, network error, unexpected payload).
 *
 * Issue types exist only for organization-owned repositories; for user-owned
 * repositories GitHub returns `issueTypes: null`, which maps to `[]` here.
 */
export async function getRepositoryIssueTypes({ repository, run = runCommand }) {
  const { owner, repo } = repositoryOwnerAndName(repository);
  if (currentHost().name === 'bitbucket') return ['bug', 'enhancement', 'proposal', 'task'];
  if (currentHost().name === 'gitlab') return [];
  if (!owner || !repo) return null;
  try {
    const payload = await readIssueJson(run, ['api', 'graphql', '-f', `query=${REPOSITORY_ISSUE_TYPES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${repo}`]);
    const repositoryData = payload?.data?.repository;
    if (payload?.error || (payload?.errors && (!Array.isArray(payload.errors) || payload.errors.length)) || !repositoryData || typeof repositoryData !== 'object') return null;
    if (repositoryData.issueTypes === null) return [];
    const nodes = repositoryData.issueTypes?.nodes;
    if (!Array.isArray(nodes) || nodes.some(node => typeof node?.name !== 'string' || !node.name.trim())) return null;
    return nodes.map(node => node?.name).filter(name => typeof name === 'string' && name);
  } catch {
    return null;
  }
}

/**
 * Decide whether `--type <issueType>` may be passed to `gh issue create`.
 *
 * `gh issue create --type` creates the issue first and only afterwards resolves
 * and applies the type. When the type is unavailable, gh exits non-zero
 * *after* the issue already exists and never prints its URL (issue #3326), so a
 * missing type must be detected before creation, not by retrying.
 *
 * Returns `{ issueType, reason }`: the canonical type name to pass (or `null`
 * to skip it) and a human-readable reason when it is skipped. When support
 * cannot be determined the requested type is kept; the post-failure lookup in
 * `createTaskIssue` still prevents duplicates in that case.
 */
export async function resolveSupportedIssueType({ repository, issueType, run = runCommand }) {
  if (!issueType) return { issueType: null, reason: null };
  const types = await getRepositoryIssueTypes({ repository, run });
  if (types === null) return { issueType, reason: null };
  const match = types.find(name => name.toLowerCase() === String(issueType).toLowerCase());
  if (match) return { issueType: match, reason: null };
  const available = types.length > 0 ? types.join(', ') : 'none (issue types are only available for organization-owned repositories)';
  return { issueType: null, reason: `issue type "${issueType}" is not available in ${repository.fullName}; available types: ${available}` };
}

function normalizeIssueText(value) {
  return normalizeNewlines(value).trim();
}

/**
 * Find an issue this process just created, so a failed `gh issue create` is
 * never blindly retried into a duplicate (issue #3326).
 *
 * Matches the exact title (and body when provided) among the most recently
 * created issues, ignoring pull requests and anything created before
 * `createdAfter` minus a small clock-skew allowance.
 */
export async function findRecentlyCreatedIssue({ repository, title, body = null, createdAfter, run = runCommand, clockSkewMs = 2 * 60 * 1000, perPage = 30, strict = false }) {
  return withRepository(repository, async () => {
    try {
      const threshold = createdAfter == null ? null : new Date(createdAfter).getTime() - clockSkewMs;
      const rows = await listIssueRows({ repository, run, state: 'all', perPage, threshold });
      const matches = [];
      for (const { item, issue } of rows) {
        if (normalizeIssueText(item.title) !== normalizeIssueText(title)) continue;
        const created = Date.parse(item.created_at);
        if (!Number.isFinite(created) || (body != null && item.body === undefined)) throw new Error('Incomplete issue creation evidence');
        if (threshold !== null && created < threshold) continue;
        if (body != null && normalizeIssueText(item.body) !== normalizeIssueText(body)) continue;
        matches.push(issue);
      }
      if (matches.length > 1) throw new Error('Multiple possible issue receipts');
      return matches[0] ?? null;
    } catch (cause) {
      if (strict) throw new Error('Duplicate lookup unavailable or incomplete. Check recently created issues before retrying. ' + cause.message, { cause });
      return null;
    }
  });
}

/**
 * `gh issue create` is not idempotent: a transient failure can arrive *after*
 * GitHub created the issue. Retry it through the shared loop anyway, but look
 * for the issue this process may already have created before every
 * re-attempt, so a retry never produces a duplicate (issues #3326, #3552).
 */
async function createIssueWithRetry({ repository, title, body, createdAfter, run, createArgs }) {
  const create = run.raw ? routeRunner(run.raw) : run;
  let attempt = 0;
  const result = await ghWithRateLimitRetry(
    async () => {
      if (attempt++ > 0) {
        const existing = await findRecentlyCreatedIssue({ repository, title, body, createdAfter, run, strict: true });
        if (existing) return { code: 0, stdout: existing.url, stderr: '', existing };
      }
      return create('gh', createArgs);
    },
    { label: 'gh issue create', retryTruncatedReply: false }
  ).catch(taskCommandFailure);
  if (result?.existing) return { ...result, existing: parseCreatedTaskIssueOutput(result.existing.url, repository, result.existing.number) };
  if (result?.code === 0 && !result.signal) {
    try {
      return { ...result, existing: parseCreatedTaskIssueOutput(result.stdout, repository) };
    } catch (cause) {
      const existing = await findRecentlyCreatedIssue({ repository, title, body, createdAfter, run, strict: true });
      if (!existing) throw cause;
      return { ...result, existing };
    }
  }
  return result ?? { code: 1, stderr: 'Missing issue creation reply' };
}

/**
 * Create an issue via `gh issue create`.
 *
 * `issueType` and `labels` are optional and best-effort: issue types are
 * configured per organization and labels per repository, so a target repo may
 * not have them (issue #1733).
 *
 * Creating an issue is not idempotent, so a failure is never retried blindly
 * (issue #3326):
 * 1. The issue type is checked before creation and dropped when the repository
 *    does not offer it, because `gh issue create --type` fails only *after* the
 *    issue was created.
 * 2. When `gh issue create` still fails, the most recent issues are checked for
 *    one this call just created; if it exists it is returned instead of being
 *    created a second time.
 * 3. Only a missing label before creation allows one retry without the
 *    optional metadata (labels are resolved by gh before creation, so a missing
 *    label never leaves an issue behind).
 */
export async function createTaskIssue(options) {
  return withRepository(options.repository, () => createTaskIssueForTarget(options));
}
async function createTaskIssueForTarget({ repository, title, body, issueType = null, labels = [], run = runCommand, log = null, verbose = false }) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-mind-task-issue-'));
  const bodyFile = path.join(tempDir, 'body.md');
  const debug = async message => {
    if (verbose) await log?.(`[issue-create] ${message}`);
  };

  try {
    await writeSanitizedPublicationFile(bodyFile, body);
    const sanitizedTitle = await sanitizeForPublication(title);
    const sanitizedBody = await fs.readFile(bodyFile, 'utf8');

    const typeDecision = await resolveSupportedIssueType({ repository, issueType, run });
    if (issueType && !typeDecision.issueType) {
      await log?.(`⚠️  Creating issue without type: ${typeDecision.reason}`);
    }
    const effectiveIssueType = typeDecision.issueType;
    await debug(`repository=${repository.fullName} requestedType=${issueType || '(none)'} effectiveType=${effectiveIssueType || '(none)'} labels=${labels.join(',') || '(none)'}`);

    const createdAfter = new Date();
    const createOptions = { repository, title: sanitizedTitle, body: sanitizedBody, createdAfter, run };
    const result = await createIssueWithRetry({ ...createOptions, createArgs: buildCreateIssueArgs({ repository, title: sanitizedTitle, bodyFile, issueType: effectiveIssueType, labels }) });
    await debug(`gh issue create exited with code ${result.code}`);
    if (result.existing) return result.existing;

    const output = commandOutputText(result);
    const primary = diagnoseFailure(currentHost().displayName + ' issue creation', { ...result, stderr: output }).message;
    // gh resolves a missing label before issuing the mutation. A type
    // failure, in contrast, can occur after GitHub has created the issue.
    const missingLabel = currentHost().name === 'github' && labels.length > 0 && /^could not add label: [^\n]+ not found$/i.test(output);

    const existing = await findRecentlyCreatedIssue({ ...createOptions, strict: !missingLabel }).catch(cause => {
      throw new Error(primary + ' ' + diagnoseFailure('Issue reconciliation', cause).message, { cause });
    });
    if (existing) {
      await log?.(`⚠️  gh issue create reported an error (${primary}), but the issue was created: ${existing.url}; not retrying to avoid a duplicate`);
      return existing;
    }

    if (!missingLabel) {
      throw new Error(primary);
    }

    await log?.(`⚠️  Could not create issue with type/labels (${primary}); retrying without them`);
    const retry = await createIssueWithRetry({ ...createOptions, createArgs: buildCreateIssueArgs({ repository, title: sanitizedTitle, bodyFile }) });
    await debug(`retry gh issue create exited with code ${retry.code}`);

    if (!retry.existing) {
      const existing = await findRecentlyCreatedIssue({ ...createOptions, strict: true });
      if (existing) return { ...existing, omittedMetadata: [issueType && 'type', labels.length && 'labels'].filter(Boolean) };
      throw new Error(primary + ' ' + diagnoseFailure('Issue creation without metadata', { ...retry, stderr: commandOutputText(retry) }).message);
    }
    return { ...retry.existing, omittedMetadata: [issueType && 'type', labels.length && 'labels'].filter(Boolean) };
  } finally {
    await removeDraft(tempDir, log);
  }
}

// A standing task is reused only within the selected project. The full
// listing covers newly created issues before GitHub search indexes them.
export async function findOpenIssueWithTitle({ repository, title, run = runCommand, perPage = 100 }) {
  return withRepository(repository, async () => {
    const match = rows => rows.find(({ item }) => normalizeIssueText(item.title) === normalizeIssueText(title))?.issue ?? null;
    try {
      const listed = match(await listIssueRows({ repository, run, state: 'open', perPage }));
      if (listed || currentHost().name !== 'github') return listed;
      const query = `repo:${repository.fullName} is:issue is:open in:title "${String(title).replace(/"/g, ' ')}"`;
      const found = await readIssueJson(run, ['api', '-X', 'GET', 'search/issues', '-f', `q=${query}`, '-f', 'sort=created', '-f', 'order=desc', '-f', 'per_page=30']);
      if (found?.error || found?.errors || found?.incomplete_results) throw new Error('Incomplete issue search');
      return match(issueRows(repository, [found?.items], 'open'));
    } catch (cause) {
      throw new Error('Standing issue lookup failed. ' + cause.message, { cause });
    }
  });
}

/**
 * `createTaskIssue` for an issue with a fixed title: a repeated run refreshes
 * the body of the open issue an earlier run created and returns it with
 * `reused: true` instead of filing the same task again (issue #3684), so
 * `/solve` continues that issue's pull request.
 */
export async function createOrReuseTaskIssue(options) {
  return withRepository(options.repository, () => createOrReuseTaskIssueForTarget(options));
}
async function createOrReuseTaskIssueForTarget({ repository, title, body, issueType = null, labels = [], run = runCommand, log = null, verbose = false }) {
  const existing = await findOpenIssueWithTitle({ repository, title: await sanitizeForPublication(title), run });
  if (!existing) return createTaskIssue({ repository, title, body, issueType, labels, run, log, verbose });

  return refreshTaskIssue({ repository, existing, body, run, log });
}

export async function refreshTaskIssue(options) {
  return withRepository(options.repository, () => refreshForTarget(options));
}

async function refreshForTarget({ repository, existing, body, previousBody, run = runCommand, log }) {
  if (!Number.isSafeInteger(existing?.number)) throw new Error('Invalid issue identity');
  parseCreatedTaskIssueOutput(existing.url, repository, existing.number);
  const args = [String(existing.number), '--repo', repository.fullName];
  const matches = async expected => {
    try {
      const current = await readIssueJson(run, ['issue', 'view', ...args, '--json', 'number,url,state,body']);
      if (current?.number !== existing.number || current.state !== 'OPEN' || typeof current.body !== 'string') return false;
      parseCreatedTaskIssueOutput(current.url, repository, existing.number);
      return normalizeIssueText(current.body) === normalizeIssueText(expected);
    } catch (error) {
      await log?.(diagnoseFailure('Issue readback', error).publicMessage);
      return false;
    }
  };
  if (previousBody !== undefined && !(await matches(await sanitizeForPublication(previousBody)))) {
    await log?.('Issue changed or is unavailable. Keeping the existing body.');
    return { ...existing, refreshed: false };
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-mind-task-issue-'));
  const bodyFile = path.join(tempDir, 'body.md');
  try {
    await writeSanitizedPublicationFile(bodyFile, body);
    const expected = await fs.readFile(bodyFile, 'utf8');
    const edit = run.raw ? routeRunner(run.raw) : run;
    let result;
    try {
      // github-retry-ok: read back this edit once. Replaying it could overwrite intervening changes.
      result = await edit('gh', ['issue', 'edit', ...args, '--body-file', bodyFile]);
    } catch (error) {
      result = taskCommandFailure(error);
    }
    const refreshed = await matches(expected);
    if (!refreshed) await log?.('Could not verify the updated body of ' + existing.url + '. ' + (result?.code === 0 ? 'The readback did not match.' : diagnoseFailure('Issue refresh', result).message));
    return { ...existing, reused: true, refreshed };
  } finally {
    await removeDraft(tempDir, log);
  }
}

async function removeDraft(tempDir, log) {
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
  } catch (error) {
    // A cleanup failure does not invalidate the receipt for an existing issue.
    await log?.(diagnoseFailure('Task draft cleanup', taskCommandFailure(error)).message);
  }
}
