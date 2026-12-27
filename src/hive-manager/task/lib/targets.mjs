import { inspect } from 'node:util';
import { createSessionStore } from '../../../lib/sessions/store.mjs';
import { matchesTaskLink, taskLink } from '../../../lib/sessions/task-target.mjs';
import { pendingLaunchStop } from '../../../lib/sessions/stop-request.mjs';
import { formatLinoTree } from '../../../lib/telegram/state/state-lino.mjs';
import { writeManagerJson } from '../../lib/terminal.mjs';
import { attributeStops } from './inspection.mjs';
import { listTrackedTasks } from '../list.mjs';

export function outputTasks(result, format = 'json') {
  if (format === 'json') return writeManagerJson(result);
  if (format === 'links-notation') return process.stdout.write(formatLinoTree({ result }, 'tasks'));
  if (format === 'text') return process.stdout.write(inspect(result, { depth: null, colors: false }) + '\n');
  throw new Error('Use --output-format json, links-notation or text.');
}

export async function trackedRecords({ report = false } = {}) {
  const [tasks, sessions] = await Promise.all([listTrackedTasks(8000), createSessionStore().load()]);
  const byId = new Map(tasks.map(task => [task.uuid, task]));
  const byName = new Map(tasks.map(task => [task.sessionName || task.options?.sessionName || task.session, task]));
  for (const { sessionName, sessionInfo: info } of sessions) {
    const id = info.sessionId || sessionName;
    let task = byId.get(info.executionUuid) || byName.get(id) || byId.get(id);
    if (!task && info.launchPending) {
      task = { uuid: id, status: 'launching', startTime: info.startTime };
      tasks.push(task);
    }
    if (!task) continue;
    task.sessionId = id;
    // For matching only. Keep private routing data out of serialized reports.
    if (report) Object.defineProperties(task, { chatId: { value: info.chatId, configurable: true }, threadId: { value: info.messageThreadId, configurable: true } });
    task.sessionName ??= sessionName;
    task.launchPending = Boolean(info.launchPending && !info.executionUuid);
    task.stopPending = Boolean(info.stopPending || (await pendingLaunchStop(id)));
    if (info.stopOutcome) task.stopOutcome = info.stopOutcome;
    if (info.memoryReports?.length) task.memoryReports = info.memoryReports.map(({ number, observedAt, kills, delta, limit, peak, startedAt, outcome }) => ({ number, observedAt, kills, delta, limit, peak, startedAt, outcome }));
    task.url ||= info.url;
    task.issueUrl ||= info.resolvedIssueUrl || info.urlContext?.resolvedIssueUrl || info.fixProgress?.issueUrl;
    task.prUrl ||= info.resolvedPullRequestUrl || info.livePullRequest?.url;
  }
  return report ? attributeStops(tasks, sessions) : tasks;
}

export function selectTargets(tasks, target) {
  const link = taskLink(target);
  return tasks.filter(task => (link ? matchesTaskLink(target, task) : [task.uuid, task.sessionId, task.sessionName, task.session, task.options?.sessionName, task.alias].includes(target))).sort((a, b) => a.uuid.localeCompare(b.uuid));
}
