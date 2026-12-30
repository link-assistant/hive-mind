import { currentHost } from '../../git-hosting/context.mjs';
import { ghJson, ghPaginated, runLinkGh } from '../issues/issue-link-verification.mjs';
import { networkFailure } from '../../network/policy.mjs';

const repos = '/user/repository_invitations';
const orgs = '/user/memberships/orgs';
const positive = id => Number.isSafeInteger(id) && id > 0;
const login = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(name);
const matches = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

function requireGitHub(kind) {
  if (!['repository', 'organization'].includes(kind)) throw new Error('Invalid invitation kind');
  if (currentHost().name !== 'github') throw new Error('User invitation acceptance requires GitHub');
}

export async function listInvitations(kind, run = runLinkGh) {
  requireGitHub(kind);
  const repository = kind === 'repository';
  const rows = await ghPaginated(run, repository ? repos : orgs);
  const seen = new Set();
  for (const item of rows) {
    const name = repository ? item?.repository?.full_name : item?.organization?.login;
    const valid = repository ? positive(item?.id) && typeof name === 'string' && /^[a-z0-9][a-z0-9-]*\/[\w.-]+$/i.test(name) : login(name) && ['pending', 'active'].includes(item.state);
    if (!valid || seen.has(name.toLowerCase()) || (repository && seen.has(item.id))) throw new Error('Invalid or repeated invitation');
    seen.add(name.toLowerCase());
    if (repository) seen.add(item.id);
  }
  return repository ? rows : rows.filter(row => row.state === 'pending');
}

// Repository acceptance returns HTTP 204. An empty body by itself cannot
// distinguish that acknowledgement from an interrupted request. For an
// uncertain outcome check both direct collaboration and the pending list.
export async function acceptInvitation(kind, item, run = runLinkGh) {
  requireGitHub(kind);
  const repository = kind === 'repository';
  const org = item.organization?.login;
  const active = row => row?.state === 'active' && matches(row.organization?.login, org);
  if (repository ? !positive(item.id) : !login(org)) throw new Error('Invalid invitation target');
  const args = repository ? ['api', '-X', 'PATCH', repos + '/' + item.id, '--include'] : ['api', '-X', 'PATCH', orgs + '/' + org, '-f', 'state=active'];
  let cause = 'invalid receipt';
  try {
    const reply = await run(args, { singleAttempt: true });
    if ((reply.code ?? 0) !== 0 || reply.signal) throw new Error(reply.stderr?.toString() || 'Invitation update interrupted', { cause: reply });
    if (repository ? /^HTTP\/\d+(?:\.\d+)? 204(?: |\r?$)/m.test(String(reply.stdout).split('\n')[0]) : active(JSON.parse(reply.stdout))) return;
  } catch (error) {
    const failure = networkFailure(error, { write: true });
    if (failure.certainty === 'refused' || failure.certainty === 'unsent') throw new Error('Invitation update refused (' + failure.code + ')', { cause: error });
    cause = failure.code;
  }
  try {
    if (!repository) {
      if (active(await ghJson(run, ['api', orgs + '/' + org]))) return;
    } else if (positive(item.repository?.id)) {
      const remaining = await listInvitations(kind, run);
      if (!remaining.some(row => row.id === item.id || matches(row.repository.full_name, item.repository.full_name))) {
        const collaborations = await ghPaginated(run, '/user/repos?affiliation=collaborator&per_page=100');
        if (collaborations.some(row => row?.id === item.repository.id && matches(row.full_name, item.repository.full_name))) return;
      }
    }
  } catch (error) {
    cause += ' / readback ' + networkFailure(error).code;
  }
  throw new Error('Invitation acceptance unconfirmed (' + cause + '). Check membership before retrying.');
}
