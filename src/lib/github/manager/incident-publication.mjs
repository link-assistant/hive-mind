import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { incidentGitHub, withIncidentDeadline } from './incident.mjs';
import { resolveBotStateDir } from '../../sessions/store.mjs';
import { withStateLock } from '../../runtime/state-lock.mjs';
import { githubIssueJson, reportUrl } from './issue-history.mjs';

export function withIncidentLock(name, operation) {
  const trace = process.env.HIVE_MIND_VERBOSE === '1' ? message => console.warn(message) : null;
  return withStateLock(name, () => withIncidentDeadline(operation), { timeoutMs: 5000, staleMs: 60_000, heartbeatMs: 10_000, trace, log: trace });
}

export function incidentKey(destination, marker, followUp) {
  return createHash('sha256')
    .update(`${destination}${followUp === undefined ? '' : `#${followUp}`}\0${marker}`)
    .digest('hex');
}

export function publicationUrl(destination, followUp, url) {
  const valid = reportUrl(destination, url);
  if (!valid) return null;
  const [issue, comment] = valid.split('/').at(-1).split('#');
  return followUp === undefined ? (!comment ? valid : null) : Number(issue) === followUp && comment ? valid : null;
}

export async function postIncident({ destination, followUp, title, body }) {
  const action = followUp === undefined ? ['create', '--title', title] : ['comment', String(followUp)];
  const stdout = await incidentGitHub(['issue', ...action, '--repo', `github.com/${destination}`, '--body', body]);
  const url = publicationUrl(destination, followUp, stdout);
  if (!url) throw new Error('GitHub returned no confirmed incident URL.');
  const target = followUp === undefined ? url.split('/').at(-1) : 'comments/' + url.split('#issuecomment-').at(-1);
  const receipt = await githubIssueJson([`repos/${destination}/issues/${target}`]);
  if (receipt?.html_url !== url || receipt.body !== body || (followUp === undefined && (receipt.pull_request || receipt.title !== title))) throw new Error('GitHub could not confirm incident contents.');
  return url;
}

export async function writePublicationState(path, state, exclusive = false) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state)}\n`, { flag: 'wx', mode: 0o600 });
    if (exclusive) await link(temp, path);
    else await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readState(path) {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid incident publication record.');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Could not read the local incident publication record ${path}. Verify the incident on GitHub before repairing the record.`, { cause: error });
  }
}

export async function readSinglePublication(destination, marker, followUp) {
  const path = join(resolveBotStateDir(), `incident-${incidentKey(destination, marker, followUp)}.json`);
  const state = await readState(path);
  if (state === null) return null;
  if (state.pending === true) {
    // Older versions only recorded {pending:true}. Use the intent file's
    // timestamp to include these writes in pre-index recovery as well.
    const since = state.since ?? new Date((await stat(path)).mtimeMs - 60_000).toISOString();
    return { ...state, since };
  }
  const url = publicationUrl(destination, followUp, state.url);
  if (!url) throw new Error('The single-incident receipt has no confirmed incident URL.');
  return { source: 'single-incident-receipt', url };
}

export function batchPublicationState(destination, marker) {
  const key = incidentKey(destination, marker);
  const path = join(resolveBotStateDir(), `incident-batch-${key}.json`);
  return {
    path,
    read: () => readState(path),
    lock: operation => withIncidentLock(`hive-manager-incident-batch-${key}`, operation),
    write: state => writePublicationState(path, state),
  };
}
