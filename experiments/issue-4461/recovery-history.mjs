// Read only the historical recovery comments from universal-translator PR 91.
// Never publish the diff bodies. GitHub may omit intermediate revisions.
import process from 'node:process';
import console from 'node:console';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const comments = [8142164099, 8159744428, 8178470469, 8193241871];
const query = `query($id:ID!, $endCursor:String) {
  node(id:$id) {
    ... on IssueComment {
      createdAt lastEditedAt
      userContentEdits(first:50,after:$endCursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { id editedAt deletedAt diff }
      }
    }
  }
}`;

export function describeHistory(pages) {
  const first = pages[0]?.data?.node;
  const edits = [];
  const ids = new Set();
  for (const [index, page] of pages.entries()) {
    const node = page.data?.node;
    const part = node?.userContentEdits;
    if (page.errors?.length || !Array.isArray(part?.nodes) || node.createdAt !== first.createdAt || node.lastEditedAt !== first.lastEditedAt || part.totalCount !== first.userContentEdits.totalCount || part.pageInfo?.hasNextPage !== index < pages.length - 1) throw new Error('Incomplete or changing comment history');
    for (const edit of part.nodes) {
      if (!edit?.id || ids.has(edit.id) || !Number.isFinite(Date.parse(edit.editedAt)) || edit.deletedAt || typeof edit.diff !== 'string') throw new Error('Unavailable or repeated revision');
      edits.push(edit);
      ids.add(edit.id);
    }
  }
  if (!edits.length || edits.length !== first.userContentEdits.totalCount) throw new Error('Missing revisions');
  edits.sort((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt));
  const original = edits[0];
  if (original.editedAt !== first.createdAt || (first.lastEditedAt && edits.at(-1).editedAt !== first.lastEditedAt) || edits[1]?.editedAt === original.editedAt) throw new Error('Ambiguous original or last revision');
  const scheduled = /^<!-- hive-mind:recovery-lifecycle -->\r?\n⏳ Recovery scheduled \(attempt (\d+)\)/.exec(original.diff);
  const restarted = edits.find(edit => /^⚠️ Working session restarted automatically \(recovery \d+\/\d+\)\./m.test(edit.diff));
  return {
    revisionsReturned: edits.length,
    createdAt: first.createdAt,
    scheduledAttempt: scheduled ? Number(scheduled[1]) : null,
    recordedExit137: /^Original solve \/ container exit: 137\r?$/m.test(original.diff),
    nextVisibleRevision: edits[1]?.editedAt ?? null,
    earliestVisibleRestartClaim: restarted?.editedAt ?? null,
    lastEditedAt: first.lastEditedAt,
  };
}

async function readHistory(comment) {
  const gh = promisify(execFile);
  const { stdout: node } = await gh('gh', ['api', 'repos/link-foundation/universal-translator/issues/comments/' + comment, '--jq', '.node_id']);
  const { stdout } = await gh('gh', ['api', 'graphql', '--paginate', '--slurp', '-f', 'id=' + node.trim(), '-f', 'query=' + query]);
  return describeHistory(JSON.parse(stdout));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const comment of comments) {
    const history = await readHistory(comment);
    console.log(JSON.stringify({ comment, ...history }));
  }
}
