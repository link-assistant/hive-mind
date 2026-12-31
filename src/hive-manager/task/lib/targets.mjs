import { sessionEvidence } from './session-evidence.mjs';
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
  // Keep join keys out of task serialization, including text inspection.
  const routes = new Map();
  const onTracked = (info, sessionName) => {
    if (info.executionUuid) routes.set(info.executionUuid, { sessionName, chatId: info.chatId, threadId: info.messageThreadId, queueId: info.queueItemId, containerName: info.dockerContainerName });
  };
  const [tasks, sessions] = await Promise.all([listTrackedTasks(8000, report ? { onTracked } : undefined), createSessionStore().load({ strict: true })]);
  const byId = new Map(tasks.map(task => [task.uuid, task]));
  const byName = new Map();
  const claimed = new Set();
  for (const task of tasks) {
    const name = task.sessionName || task.options?.sessionName || task.session;
    if (name) byName.set(name, byName.has(name) ? null : task);
  }
  for (const { sessionName, sessionInfo: info } of sessions) {
    const id = info.sessionId || sessionName;
    if (!info.executionUuid && (byName.get(id) === null || (byName.has(id) && byId.has(id) && byName.get(id) !== byId.get(id)))) throw new Error('Multiple executions match a saved session.');
    let task = info.executionUuid ? byId.get(info.executionUuid) : byName.get(id) || byId.get(id);
    if (!task && info.launchPending) {
      task = { uuid: id, status: 'launching', startTime: info.startTime };
      tasks.push(task);
    }
    if (!task) continue;
    if (claimed.has(task.uuid) || (byId.has(task.uuid) && byId.get(task.uuid) !== task)) throw new Error('Multiple sessions match one execution.');
    claimed.add(task.uuid);
    task.sessionId = id;
    Object.defineProperty(task, 'stopRequester', { value: info.requesterUserId });
    // For matching only. Keep private routing data out of serialized reports.
    if (report) onTracked({ ...info, executionUuid: task.uuid }, sessionName);
    if (info.stopResumeCount !== undefined) task.resumeCount ??= info.stopResumeCount;
    task.sessionName ??= sessionName;
    task.launchPending = Boolean(info.launchPending && !info.executionUuid);
    task.stopPending = Boolean(info.stopPending || (await pendingLaunchStop(id)));
    Object.assign(task, sessionEvidence(info));
    task.url ||= info.url;
  }
  if (report)
    for (const task of tasks) {
      for (const [field, value] of Object.entries(routes.get(task.uuid) || {})) {
        if (value != null && task[field] == null) Object.defineProperty(task, field, { value, configurable: true });
      }
    }
  return report ? attributeStops(tasks, sessions) : tasks;
}

export function selectTargets(tasks, target) {
  const link = taskLink(target);
  return tasks.filter(task => (link ? matchesTaskLink(target, task) : [task.uuid, task.sessionId, task.sessionName, task.session, task.options?.sessionName, task.alias].includes(target))).sort((a, b) => a.uuid.localeCompare(b.uuid));
}
