import { parseParentSplitSection } from '../github/task/split-section.mjs';
import { parseRequiredClosingReferences } from '../github/repositories/repository-mode.mjs';
import { parseCloudUrl } from './hosts.mjs';
import { user } from './records.mjs';

const fields = 'id iid title webUrl state closedAt project { fullPath }';
const hierarchyQuery = `query($path:ID!, $iid:String!, $cursor:String) {
  namespace(fullPath:$path) { workItem(iid:$iid) {
    id features { hierarchy {
      parent { ${fields} }
      children(first:100,after:$cursor) { nodes { ${fields} } pageInfo { endCursor hasNextPage } }
    } }
  } }
}`;
const updateQuery = `mutation($id:WorkItemID!, $child:WorkItemID!) {
  workItemUpdate(input:{id:$id,hierarchyWidget:{childrenIds:[$child]}}) { errors workItem { id } }
}`;

async function graphql(p, query, variables) {
  const result = await p.client.request('graphql', { method: 'POST', body: { query, variables } });
  if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join(', '));
  return result.data;
}

function reference(node) {
  if (!node?.project?.fullPath || !Number(node.iid)) throw new Error('Cannot identify the referenced work item');
  const parts = node.project.fullPath.split('/');
  const repo = parts.pop();
  return { ...node, number: Number(node.iid), repo, owner: parts.join('/'), url: node.webUrl, html_url: node.webUrl, repository: { nameWithOwner: node.project.fullPath }, state: node.state === 'CLOSED' ? 'CLOSED' : 'OPEN' };
}

// Dependencies (blocks/is_blocked_by) are distinct from child work items.
// Never turn a dependency into a child or close it on the parent's behalf.
export async function hierarchy(p, target, existingIssue) {
  const children = [];
  let parent = null;
  let id;
  if (p.gl) {
    let cursor = null;
    do {
      const data = await graphql(p, hierarchyQuery, { path: target.owner + '/' + target.repo, iid: String(target.number), cursor });
      const work = data.namespace?.workItem;
      if (!work) throw new Error('Cannot read GitLab work item');
      id = work.id;
      const tree = work.features?.hierarchy;
      if (!tree) break;
      parent = tree.parent && reference(tree.parent);
      children.push(...tree.children.nodes.map(reference));
      const page = tree.children.pageInfo;
      if (page.hasNextPage && (!page.endCursor || page.endCursor === cursor)) throw new Error('Invalid hierarchy page');
      cursor = page.hasNextPage ? page.endCursor : null;
    } while (cursor);
  } else {
    const issue = existingIssue ?? (await p.getIssue(target));
    const link = parseCloudUrl(issue.body.match(/^Split from: (https:\/\/bitbucket\.org\/\S+)$/m)?.[1]);
    if (link?.valid && link.type === 'issue' && link.owner === target.owner && link.repo === target.repo) {
      // Only accept a reciprocal reference from the parent.
      const source = await p.getIssue(link);
      if (parseParentSplitSection(source.body)?.some(row => row.number === issue.number)) parent = source;
    }
    const numbers = new Set([...(parseParentSplitSection(issue.body) || []).map(row => row.number), ...parseRequiredClosingReferences(issue.body).map(Number)]);
    for (const number of numbers) children.push(await p.getIssue({ ...target, number }));
  }
  return { id, parent, children };
}

export async function attachChild(p, target, restId) {
  if (!p.gl || !/^[1-9]\d*$/.test(String(restId))) throw new Error('Expected GitLab child ID');
  const { id } = await hierarchy(p, target);
  const { workItemUpdate } = await graphql(p, updateQuery, { id, child: 'gid://gitlab/WorkItem/' + restId });
  if (workItemUpdate.errors?.length || !workItemUpdate.workItem) throw new Error(workItemUpdate.errors.join(', ') || 'Cannot attach child');
  return workItemUpdate.workItem;
}

export async function reopenEvents(p, target) {
  const data = await p.client.list(p.route({ ...target, type: 'issue' }) + (p.gl ? '/resource_state_events' : '/changes'));
  return data.filter(row => (p.gl ? row.state === 'reopened' : ['new', 'open', 'on hold'].includes(row.changes?.state?.new))).map(row => ({ event: 'reopened', created_at: row.created_at || row.created_on, actor: user(row.user) }));
}
