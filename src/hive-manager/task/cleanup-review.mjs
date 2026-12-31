// Only inspect the verified backup. Never execute Git or hooks from a stopped
// task, and never send an arbitrary remote URL from its checkout to gh.
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBoundedFile } from '../lib/files.mjs';
import { listTrackedTasks } from './list.mjs';
import { collectTaskEvidence, selectTask } from './lib/inspection.mjs';
import { finishDescription } from '../../lib/sessions/finish-evidence.mjs';
import { githubIssueJson } from '../../lib/github/manager/issue-history.mjs';
import { withIncidentDeadline } from '../../lib/github/manager/incident.mjs';

export async function verifyInterruptedCheckout({ report, directory, read = githubIssueJson }) {
  const target = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(report.prUrl);
  if (!target || report.exitCode !== 255) throw new Error('Missing interrupted pull request');
  const file = async name => (await readBoundedFile(join(directory, name), 256 * 1024, 'backup', { noFollow: true })).toString('utf8');
  const inventory = await file('inventory');
  const heads = [...inventory.matchAll(/^HEAD ([a-f0-9]{40}) staged=0 unstaged=0 untracked=0$/gm)];
  if ((await file('workspaces')).trim().split('\n').length !== 1 || heads.length !== 1 || /^Nested HEAD |^Stash present/m.test(inventory)) throw new Error('Checkout requires review');
  const pr = await read(['repos/' + target[1] + '/pulls/' + target[2]]);
  if (pr.html_url?.toLowerCase() !== report.prUrl.toLowerCase() || pr.number !== Number(target[2]) || !['open', 'closed'].includes(pr.state) || pr.head?.sha !== heads[0][1] || typeof pr.head?.ref !== 'string' || !pr.head.ref || !inventory.split('\n').includes('Branch ' + pr.head.ref)) throw new Error('Remote head unverified');
  return pr.head.sha;
}

async function review(uuid, container, directory) {
  const tasks = await listTrackedTasks();
  const task = selectTask(tasks, uuid);
  if (task.uuid !== uuid || (task.options?.containerId ?? task.processIds?.containerId) !== container || task.status !== 'executed' || task.exitCode !== 255) throw new Error('Execution changed');
  const report = await collectTaskEvidence(tasks, { uuid });
  console.log(finishDescription(task));
  console.log('Completed agent turns observed', report.evidence.completedTurns ?? 0, '· wrapper', report.evidence.wrapper);
  if (directory) {
    const head = await verifyInterruptedCheckout({ report, directory });
    console.log('Verified checkout and remote head', head);
  } else console.log('Remote verification pending a private Git checkpoint. Preserve logs, mounted state and database history.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await withIncidentDeadline(() => review(...process.argv.slice(2)));
  } catch {
    console.error('Interrupted checkout, attempt or remote state unverified. Keep the container and review the private backup.');
    process.exitCode = 1;
  }
}
