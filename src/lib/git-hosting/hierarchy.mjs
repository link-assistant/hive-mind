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

const isWorkItem = id => typeof id === 'string' && /^gid:\/\/gitlab\/WorkItem\/[1-9]\d*$/.test(id);

async function graphql(p, query, variables) {
  const result = await p.client.request('graphql', { method: 'POST', body: { query, variables } });
  if (!result?.data || (result.errors != null && (!Array.isArray(result.errors) || result.errors.length))) throw new Error('GitLab work item request failed');
  return result.data;
}

function reference(node) {
  if (!isWorkItem(node?.id) || !node?.project?.fullPath?.includes('/') || !Number.isSafeInteger(Number(node.iid)) || !/^[1-9]\d*$/.test(String(node.iid)) || !['OPEN', 'OPENED', 'CLOSED'].includes(node.state)) throw new Error('Cannot identify the referenced work item');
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
    const cursors = new Set();
    const seen = new Set();
    let cursor = null;
    do {
      const data = await graphql(p, hierarchyQuery, { path: target.owner + '/' + target.repo, iid: String(target.number), cursor });
      const work = data.namespace?.workItem;
      if (!isWorkItem(work?.id) || (id && id !== work.id)) throw new Error('Cannot verify GitLab work item identity');
      id = work.id;
      const tree = work.features?.hierarchy;
      const page = tree?.children?.pageInfo;
      if (!Array.isArray(tree?.children?.nodes) || typeof page?.hasNextPage !== 'boolean') throw new Error('Incomplete hierarchy page');
      if (cursor && parent?.id !== tree.parent?.id) throw new Error('Parent changed during hierarchy lookup');
      parent = tree.parent && reference(tree.parent);
      for (const node of tree.children.nodes) {
        const child = reference(node);
        if (seen.has(child.id) || child.id === id) throw new Error('Repeated hierarchy child');
        seen.add(child.id);
        children.push(child);
      }
      if (page.hasNextPage) {
        if (typeof page.endCursor !== 'string' || !page.endCursor.trim() || cursors.has(page.endCursor)) throw new Error('Invalid hierarchy page');
        cursors.add(page.endCursor);
      }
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
  if (!p.gl || !(typeof restId === 'string' || Number.isSafeInteger(restId)) || !/^[1-9]\d*$/.test(String(restId))) throw new Error('Expected GitLab child ID');
  const { id, children } = await hierarchy(p, target);
  const child = 'gid://gitlab/WorkItem/' + restId;
  if (child === id) throw new Error('Cannot attach a work item to itself');
  if (children.some(row => row.id === child)) return { id };
  let result;
  let lost;
  try {
    result = await graphql(p, updateQuery, { id, child });
  } catch (error) {
    // The mutation may already have reached GitLab. Re-read before a caller
    // considers another attempt and keep the original failure as the cause.
    lost = error;
  }
  const update = result?.workItemUpdate;
  if (!lost && (update?.workItem?.id !== id || !Array.isArray(update.errors) || update.errors.length)) throw new Error('Cannot confirm GitLab attachment');
  const after = await hierarchy(p, target);
  if (after.id !== id || !after.children.some(row => row.id === child)) throw new Error('Could not confirm GitLab child attachment', { cause: lost });
  return { id };
}

export async function reopenEvents(p, target) {
  const data = await p.client.list(p.route({ ...target, type: 'issue' }) + (p.gl ? '/resource_state_events' : '/changes'));
  return data.filter(row => (p.gl ? row.state === 'reopened' : ['new', 'open', 'on hold'].includes(row.changes?.state?.new))).map(row => ({ event: 'reopened', created_at: row.created_at || row.created_on, actor: user(row.user) }));
}
