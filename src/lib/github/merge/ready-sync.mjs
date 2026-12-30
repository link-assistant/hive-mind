/** Current, repository-scoped /merge evidence and ready label sync (#1367, #1413). */
import { issueUrlFor, pullUrlFor, repositoryUrl } from '../../git-hosting/context.mjs';
import { validItemNumber, validPath, parseCloudUrl } from '../../git-hosting/hosts.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { listRecords } from '../automation/actions.mjs';
import { ghJson, runLinkGh } from '../issues/issue-link-verification.mjs';
import { extractDeclaredClosingReferences, prClosesIssue } from '../linking.mjs';
import { selectSessionPullRequest } from '../pulls/session-own-pr.mjs';

export const READY_LABEL = { name: 'ready', description: 'Is ready to be merged', color: '0E8A16' };
const fields = 'number,title,url,createdAt,state,labels';
const fieldsFor = kind => (kind === 'pr' ? fields + ',body,headRefName,author,mergeable,mergeStateStatus,isDraft' : fields);
const named = label => typeof label?.name === 'string' && label.name.trim();
const hasReady = row => row.labels.some(label => label.name.toLowerCase() === READY_LABEL.name);
export const closesReadyIssue = (pr, number, owner, repo) => prClosesIssue(pr.body, number, owner, repo, { declaredOnly: true });
export function mergeRepository(owner, repo) {
  if (!validPath(owner) || !validPath(repo) || repo.includes('/')) throw new Error('Invalid merge repository');
  return owner + '/' + repo;
}
export function mergeDiagnostic(error) {
  return sanitizeCredentialText(error instanceof SyntaxError ? 'Invalid merge response JSON' : error?.stderr?.toString().trim() || error?.message || 'Unknown merge response').slice(0, 500);
}
export async function mergeRead(run, args) {
  try {
    return await ghJson(run, args);
  } catch (error) {
    throw new Error(mergeDiagnostic(error), { cause: error });
  }
}
// An edit may have succeeded even if its transport failed. Call once and let
// the caller establish the effect separately by reading the same object.
export async function editOnce(run, args) {
  try {
    const result = await run(args, { singleAttempt: true });
    if ((result?.code ?? 0) !== 0) throw new Error(result.stderr?.toString() || 'Label edit failed');
    return null;
  } catch (error) {
    return mergeDiagnostic(error);
  }
}

function validateTarget(row, kind, owner, repo, number) {
  const expected = (kind === 'pr' ? pullUrlFor : issueUrlFor)(owner, repo, number);
  const native = parseCloudUrl(row?.url);
  const same = native?.valid ? native.canonical === expected : typeof row?.url === 'string' && row.url.toLowerCase() === expected.toLowerCase();
  if (!same || row.number !== Number(number) || row.state !== 'OPEN' || row.error || row.errors || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt)) || !Array.isArray(row.labels) || !row.labels.every(named)) throw new Error('Unverified open merge target for ' + kind + ' #' + number);
  if (kind === 'pr' && (typeof row.body !== 'string' || typeof row.headRefName !== 'string' || !row.headRefName.trim())) throw new Error('Incomplete pull request target');
  return row;
}

export async function readMergeEntity(kind, owner, repo, number, run = runLinkGh) {
  if (!validItemNumber(number)) throw new Error('Invalid merge target number');
  const row = await mergeRead(run, [kind, 'view', String(number), '--repo', mergeRepository(owner, repo), '--json', fieldsFor(kind)]);
  return validateTarget(row, kind, owner, repo, number);
}

/** Use the repository connection so text search cannot cap or approximate links. */
export async function listMergeEntities(kind, owner, repo, run = runLinkGh, onlyReady = true) {
  const filter = onlyReady ? ['--label', READY_LABEL.name] : [];
  const rows = await mergeRead(run, [kind, 'list', '--repo', mergeRepository(owner, repo), ...filter, '--state', 'open', '--json', fieldsFor(kind), '--limit', '1000000']);
  if (!Array.isArray(rows) || rows.length >= 1000000) throw new Error('Incomplete merge inventory');
  const seen = new Set();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.number) || row.number < 1 || seen.has(row.number)) throw new Error('Invalid or duplicate merge inventory entry');
    validateTarget(row, kind, owner, repo, row.number);
    if (onlyReady && !hasReady(row)) throw new Error('Unconfirmed ready label in merge inventory');
    seen.add(row.number);
  }
  return rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** Select open PRs on the current host. REST url can name an API issue even
 * for a PR, so check the browser URL against the actual PR number. */
export async function getLinkedPRsFromTimeline(owner, repo, issueNumber, verbose = false, run = runLinkGh) {
  if (!validItemNumber(issueNumber)) throw new Error('Invalid issue number');
  const endpoint = 'repos/' + mergeRepository(owner, repo) + '/issues/' + issueNumber + '/timeline';
  const timeline = listRecords(await mergeRead(run, ['api', endpoint, '--paginate', '--slurp']));
  const linked = new Map();
  for (const event of timeline) {
    if (typeof event.event !== 'string' || !event.event) throw new Error('Invalid timeline event');
    if (event.event !== 'cross-referenced') continue;
    const source = event.source?.issue;
    if (!source && event.source?.type !== 'commit') throw new Error('Missing timeline cross-reference');
    if (!source?.pull_request || source.state === 'closed') continue;
    if (typeof source.html_url !== 'string' || !Number.isSafeInteger(source.number) || source.number < 1 || source.state !== 'open') throw new Error('Missing timeline PR identity');
    if (!source.html_url.toLowerCase().startsWith(repositoryUrl(owner, repo).toLowerCase() + '/')) continue;
    if (source.html_url.toLowerCase() !== pullUrlFor(owner, repo, source.number).toLowerCase() || (source.body !== null && typeof source.body !== 'string')) throw new Error('Mismatched timeline PR target');
    if (closesReadyIssue(source, issueNumber, owner, repo)) linked.set(source.number, { number: source.number, title: source.title || '' });
  }
  if (verbose) console.log('[VERBOSE] /merge: Linked open PRs for issue #' + issueNumber + ': ' + linked.size);
  return [...linked.values()];
}

async function copyReady(kind, owner, repo, issueNumber, prNumber, run) {
  const pr = await readMergeEntity('pr', owner, repo, prNumber, run);
  const issue = await readMergeEntity('issue', owner, repo, issueNumber, run);
  const [source, target] = kind === 'pr' ? [issue, pr] : [pr, issue];
  if (!hasReady(source) || !closesReadyIssue(pr, issueNumber, owner, repo)) throw new Error('Ready source or closing declaration changed');
  if (hasReady(target) || (kind === 'pr' && !selectSessionPullRequest([pr], issueNumber))) return false;
  const error = await editOnce(run, [kind, 'edit', String(target.number), '--repo', mergeRepository(owner, repo), '--add-label', READY_LABEL.name]);
  const current = await readMergeEntity(kind, owner, repo, target.number, run);
  if (!hasReady(current)) throw new Error(error || 'Ready label not confirmed after edit');
  return true;
}

export async function syncReadyTags(owner, repo, verbose = false, run = runLinkGh) {
  const details = [];
  const errorDetails = [];
  const attempted = new Set();
  const copy = async (kind, issueNumber, prNumber) => {
    const key = kind + ':' + (kind === 'issue' ? issueNumber : prNumber);
    if (attempted.has(key)) return;
    const item = { type: kind === 'issue' ? 'pr-to-issue' : 'issue-to-pr', prNumber, issueNumber };
    try {
      if (await copyReady(kind, owner, repo, issueNumber, prNumber, run)) {
        details.push(item);
        attempted.add(key);
      }
    } catch (error) {
      attempted.add(key);
      errorDetails.push({ ...item, error: mergeDiagnostic(error) });
    }
  };
  try {
    const prs = await listMergeEntities('pr', owner, repo, run);
    const issues = await listMergeEntities('issue', owner, repo, run);
    const labeledIssues = new Set(issues.map(row => row.number));
    const labeledPulls = new Set(prs.map(row => row.number));
    for (const pr of prs) {
      const ref = extractDeclaredClosingReferences(pr.body).find(r => !r.owner || (r.owner + '/' + r.repo).toLowerCase() === (owner + '/' + repo).toLowerCase());
      if (ref && !labeledIssues.has(Number(ref.number))) await copy('issue', Number(ref.number), pr.number);
    }
    for (const issue of issues) {
      try {
        const links = await getLinkedPRsFromTimeline(owner, repo, issue.number, verbose, run);
        for (const pr of links) if (!labeledPulls.has(pr.number)) await copy('pr', issue.number, pr.number);
      } catch (error) {
        errorDetails.push({ type: 'issue-to-pr', issueNumber: issue.number, error: mergeDiagnostic(error) });
      }
    }
  } catch (error) {
    errorDetails.push({ type: 'fetch', error: mergeDiagnostic(error) });
  }
  if (verbose) console.log('[VERBOSE] /merge: Synced ' + details.length + ' labels, ' + errorDetails.length + ' errors');
  return { synced: details.length, errors: errorDetails.length, details, errorDetails };
}
