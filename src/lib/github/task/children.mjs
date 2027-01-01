import { randomUUID, createHash } from 'node:crypto';
import { currentHost } from '../../git-hosting/context.mjs';
import { routeRunner } from '../../git-hosting/routing.mjs';
import { completeResponse } from '../../git-hosting/checks.mjs';
import { runCommand } from '../fix/github.mjs';
import { createTaskIssue, refreshTaskIssue } from './issue-creation.mjs';
import { parseCreatedTaskIssueOutput, readIssueJson, listIssueRows } from './issue-receipts.mjs';
import { appendOrReplaceParentSplitSection, buildAddSubIssueApiArgs, buildListSubIssuesApiArgs, formatChildIssueBody, normalizeSplitTasks, parseParentSplitSection } from './split.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';

const project = ({ owner, repo, url }) => ({ owner, repo, url, fullName: owner + '/' + repo });
const text = value => value.replace(/\r\n?/g, '\n').trim();

export async function fetchIssue(issue, run = runCommand) {
  const repository = project(issue);
  const data = await readIssueJson(run, ['issue', 'view', String(issue.number), '--repo', repository.fullName, '--json', 'title,body,number,url,labels,state']);
  if (!completeResponse(data) || data.number !== issue.number || typeof data.title !== 'string' || typeof data.body !== 'string' || !Array.isArray(data.labels) || data.labels.some(label => typeof label?.name !== 'string' || !label.name.trim()) || !['OPEN', 'CLOSED'].includes(data.state)) throw new Error('Incomplete split issue receipt');
  const identity = parseCreatedTaskIssueOutput(data.url, repository, issue.number);
  return { ...identity, title: data.title, body: data.body, state: data.state, labels: data.labels.map(label => label.name) };
}

const pendingPrefix = '<!-- hive-mind-task-split:pending ';
export function splitSource(parent) {
  const body = parent.body.trimEnd();
  if (!body.includes('<!-- hive-mind-task-split:pending')) return { body };
  const match = /<!-- hive-mind-task-split:pending ([a-f0-9-]{36}) ([a-f0-9]{64}) ([1-9]\d*) -->$/.exec(body);
  if (!match || body.indexOf(pendingPrefix) !== match.index || parseParentSplitSection(body.slice(0, match.index))) throw new Error('Ambiguous pending split. Reconcile the parent before retrying.');
  return { body: body.slice(0, match.index).trimEnd(), batch: match[1], digest: match[2], attempted: Number(match[3]) };
}

const batchTag = batch => '<!-- hive-split-batch ' + batch + ' -->';
const fingerprint = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

// Keep the proposal bound to the same parent even between a completed
// planning step and the first remote reservation.
export async function bindSplitSource(parent, checkpoint) {
  if (!checkpoint) return;
  const source = splitSource(parent);
  const identity = fingerprint([parent.url, parent.title, source.body]);
  if (checkpoint.state.parent && checkpoint.state.parent !== identity) throw new Error('Split parent changed. Verify the retained plan before retrying.');
  if (checkpoint.state.parent && checkpoint.state.split?.batch !== source.batch) throw new Error('Retained split reservation changed. Verify the original batch.');
  if (!checkpoint.state.parent) {
    checkpoint.state.parent = identity;
    if (source.batch) checkpoint.state.split = { batch: source.batch, attempted: source.attempted };
    await checkpoint.save();
  }
}

async function readBatch(repository, source, run) {
  const existing = await listIssueRows({ repository, run, state: 'all', perPage: 100 });
  if (existing.some(({ item }) => !completeResponse(item) || item.body === undefined)) throw new Error('Incomplete split issue listing');
  const batchRows = existing.filter(({ item }) => item.body?.includes(batchTag(source.batch)));
  if (batchRows.length !== source.attempted) throw new Error('Missing or ambiguous split issues. Check the pending batch before retrying.');
  return batchRows;
}

// A failure during linking needs no new model output. Reconstruct only a
// complete plan, checking both the reciprocal footer and the saved digest.
export async function recoverSplitTasks(parent, count, run = runCommand) {
  const source = splitSource(parent);
  if (!source.batch || source.attempted < count) return null;
  if (source.attempted !== count) throw new Error('Pending split count changed');
  const entries = await readBatch(project(parent), source, run);
  const plan = new Map();
  const tasks = new Map();
  for (const { item } of entries) {
    const body = text(item.body);
    const at = body.lastIndexOf('\n\n---\n\nSplit from: ');
    const match = /\nSplit task: ([1-9]\d*) of ([1-9]\d*)\nDependencies: ([^\n]+)\n/.exec(body.slice(at));
    const slot = Number(match?.[1]);
    if (at < 0 || !match || Number(match[2]) !== count || slot > count || tasks.has(slot)) throw new Error('Ambiguous split child footer');
    const task = { title: item.title, body: body.slice(0, at), dependencies: match[3] === 'None' ? [] : match[3].split(', ').map(edge => Number(edge.slice(5))) };
    const expected = formatChildIssueBody({ parentIssue: parent, task, index: slot - 1, splitCount: count });
    if (body !== expected + '\n' + batchTag(source.batch)) throw new Error('Split child parent or dependencies changed');
    tasks.set(slot, task);
    plan.set(slot, { title: item.title, body });
  }
  const ordered = map => entries.map((_, i) => map.get(i + 1));
  if (fingerprint(ordered(plan)) !== source.digest) throw new Error('Pending split content changed');
  return normalizeSplitTasks(ordered(tasks), count, { strict: true });
}

async function changeParent(parent, body, run, log) {
  const result = await refreshTaskIssue({ repository: project(parent), existing: parent, previousBody: parent.body, body, run, log });
  if (!result.refreshed) throw new Error('Cannot verify the split parent edit. Check the issue before retrying.');
  parent.body = body;
}

async function readChild(parent, child, expected, run) {
  const repository = project(parent);
  if (child.number === parent.number) throw new Error('Split child issue cannot be its parent');
  const row = await readIssueJson(run, ['api', 'repos/' + repository.fullName + '/issues/' + child.number]);
  if (!completeResponse(row) || row.pull_request || row.number !== child.number || !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.body !== 'string' || text(row.body) !== expected.body || row.title !== expected.title) throw new Error('Incomplete split child issue receipt');
  const identity = parseCreatedTaskIssueOutput(row.html_url, repository, child.number);
  return { ...identity, restId: row.id, title: expected.title };
}

async function rows(run, args) {
  const pages = await readIssueJson(run, args);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray) || pages.some(page => !page.every(completeResponse))) throw new Error('Incomplete split lookup');
  return pages.flat();
}

async function linked(parent, child, run) {
  const entries = await rows(run, buildListSubIssuesApiArgs(parent));
  const id = currentHost().name === 'gitlab' ? 'gid://gitlab/WorkItem/' + child.restId : child.restId;
  const matches = entries.filter(row => row.id === id);
  if (!matches.length) return false;
  if (matches.length !== 1 || matches[0].number !== child.number) throw new Error('Ambiguous split attachment');
  parseCreatedTaskIssueOutput(matches[0].html_url, project(parent), child.number);
  return true;
}

async function once(run, args) {
  const send = run.raw ? routeRunner(run.raw) : run;
  try {
    // github-retry-ok: verify this mutation by reading the comment or the child link before deciding whether to retry.
    await send('gh', args);
  } catch {
    /* Even a lost reply may have applied. */
  }
}

export async function linkChildIssue(parent, child, run = runCommand) {
  // Bitbucket uses reciprocal body links instead of native sub-issues.
  if (currentHost().name === 'bitbucket') return;
  if (await linked(parent, child, run)) return;
  await once(run, buildAddSubIssueApiArgs({ parentIssue: parent, subIssueId: child.restId }));
  if (!(await linked(parent, child, run))) throw new Error('Cannot verify split child attachment for #' + child.number);
}

async function announce(parent, children, batch, run, checkpoint) {
  const repository = project(parent);
  const list = children.map(issue => '- #' + issue.number + ' ' + issue.title).join('\n');
  const comment = await sanitizeForPublication('Split into ' + children.length + ' tasks:\n\n' + list + '\n\n<!-- hive-receipt ' + batch + ' -->');
  if (!checkpoint?.state.split?.announcing) {
    if (checkpoint?.state.split) {
      checkpoint.state.split.announcing = true;
      await checkpoint.save();
    }
    await once(run, ['issue', 'comment', String(parent.number), '--repo', repository.fullName, '--body', comment]);
  }
  const comments = await rows(run, ['api', 'repos/' + repository.fullName + '/issues/' + parent.number + '/comments?per_page=100', '--paginate', '--slurp']);
  if (comments.filter(row => Number.isSafeInteger(row.id) && row.id > 0 && typeof row.body === 'string' && text(row.body) === comment).length !== 1) throw new Error('Split saved. Cannot verify the parent issue comment.');
}

async function childContent(parentIssue, task, index, splitCount, batch) {
  const body = formatChildIssueBody({ parentIssue, task, index, splitCount });
  return { title: await sanitizeForPublication(task.title), body: text(await sanitizeForPublication(batch ? body + '\n' + batchTag(batch) : body)) };
}

export async function createChildIssue(parent, task, index, splitCount, { run = runCommand, log, batch } = {}) {
  const content = await childContent(parent, task, index, splitCount, batch);
  const created = await createTaskIssue({ repository: project(parent), ...content, labels: parent.labels, run, log });
  return readChild(parent, created, content, run);
}

export async function updateParentIssue(parent, children, { run = runCommand, log, batch = randomUUID(), checkpoint } = {}) {
  const body = appendOrReplaceParentSplitSection(splitSource(parent).body, children);
  if (checkpoint) {
    checkpoint.state.split.final = fingerprint(body);
    await checkpoint.save();
  }
  await changeParent({ ...parent }, body, run, log);
  await announce(parent, children, batch, run, checkpoint);
}

// Reserve each slot before creating it. On restart we must find exactly one
// matching issue for every attempted slot, even when the create reply was lost.
export async function publishSplit(parentIssue, tasks, { run = runCommand, log, checkpoint } = {}) {
  const parent = { ...parentIssue };
  const repository = project(parent);
  const source = splitSource(parent);
  const saved = checkpoint?.state.split;
  const completed = parseParentSplitSection(source.body);
  if (completed && saved?.final === fingerprint(source.body)) {
    // The final edit may have landed before the acknowledgement. Recheck
    // every original child and its links, then reconcile the comment.
    if (parent.state !== 'OPEN' && !saved.announcing) throw new Error('Closed split parent. Check the final announcement.');
    if (completed.length !== tasks.length || saved.attempted !== tasks.length) throw new Error('Unexpected retained split count');
    const children = [];
    for (const [index, child] of completed.entries()) {
      const expected = await childContent(parent, tasks[index], index, tasks.length, saved.batch);
      const observed = await readChild(parent, child, expected, run);
      if (currentHost().name !== 'bitbucket' && !(await linked(parent, observed, run))) throw new Error('Missing retained split attachment');
      children.push(observed);
    }
    await announce(parent, children, saved.batch, run, checkpoint);
    return children;
  }
  if (completed || parent.state !== 'OPEN') throw new Error('Expected an open, unsplit parent issue');
  await bindSplitSource(parent, checkpoint);
  if (saved && (source.batch !== saved.batch || source.attempted !== saved.attempted || saved.announcing)) throw new Error('Retained split reservation changed. Reconcile the original parent before retrying.');
  const batch = source.batch ?? randomUUID();
  const plan = [];
  for (const [index, task] of tasks.entries()) plan.push(await childContent(parent, task, index, tasks.length, batch));
  const digest = fingerprint(plan);
  const children = [];
  if (source.batch) {
    if (source.digest !== digest || source.attempted > plan.length) throw new Error('Pending split plan changed. Reconcile the existing child issues before retrying.');
    const batchRows = await readBatch(repository, source, run);
    for (const expected of plan.slice(0, source.attempted)) {
      const matches = batchRows.filter(({ item }) => item.title === expected.title && text(item.body) === expected.body);
      if (matches.length !== 1) throw new Error('Cannot verify pending split issue');
      children.push(await readChild(parent, matches[0].issue, expected, run));
    }
  }
  for (let i = children.length; i < plan.length; i++) {
    if (checkpoint) {
      checkpoint.state.split = { batch, attempted: i + 1 };
      await checkpoint.save();
    }
    const pending = pendingPrefix + batch + ' ' + digest + ' ' + (i + 1) + ' -->';
    await changeParent(parent, (source.body + '\n\n' + pending).trim(), run, log);
    const created = await createTaskIssue({ repository, ...plan[i], labels: parent.labels, run, log });
    children.push(await readChild(parent, created, plan[i], run));
  }
  if (new Set(children.map(child => child.restId)).size !== children.length || new Set(children.map(child => child.number)).size !== children.length) throw new Error('Duplicate split child identity');
  for (const child of children) await linkChildIssue(parent, child, run);
  await updateParentIssue(parent, children, { run, log, batch, checkpoint });
  return children;
}
