import { QUEUE_TOOLS } from '../../queue/work.mjs';
import { readTaskReceipts } from '../store.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const family = name => String(name || '').replace(/(?:-resume-\d+)+$/, '');
function legacyIdentity(container, records) {
  const root = family(container.name);
  const matches = records.filter(entry => entry.isolation === 'docker' && uuid.test(entry.uuid) && (!container.uuid || entry.uuid === container.uuid) && [entry.sessionName, ...(entry.sessionNameHistory || [])].some(name => family(name) === root));
  if (matches.length !== 1) return null;
  const { command, uuid: executionUuid } = matches[0];
  const tool = String(command).match(/(?:^|[\s'"])--tool(?:=|['"\s]+)([a-z]+)\b/)?.[1];
  return { ...container, uuid: executionUuid, root, tool: container.tool || tool };
}

// Rejoin durable routes only by both UUIDs. Labels alone confer no permission
// to send Telegram messages, run recovery commands or access a repository.
function adopt(container, receipt) {
  const { id, root, name, uuid: executionUuid } = container;
  const { sessionId, tool, chatId, command, commandAlias, url, locale, args, operation, requesterUserId, messageThreadId, businessConnectionId, replyToMessageId, rootStartTime, startTime, killRecoveryAttempts } = receipt;
  if (family(sessionId) !== root || !chatId || receipt.executionUuid !== executionUuid || receipt.isolationBackend !== 'docker' || !url || !QUEUE_TOOLS.includes(tool) || (container.tool && container.tool !== tool)) return null;
  return { sessionId: root, adoptedDocker: true, executionUuid, tool, chatId, command, commandAlias, url, locale, args, operation, requesterUserId, messageThreadId, businessConnectionId, replyToMessageId, rootStartTime: rootStartTime || startTime, startTime: new Date(), killRecoveryAttempts, isolationBackend: 'docker', dockerContainerName: name, observedContainerId: id, containerSeenAt: new Date().toISOString() };
}

export function createDockerInventory({ runner, activeSessions, trackSession, eventsPath, readReceipts = readTaskReceipts, verbose = false }) {
  let pending;
  async function refresh() {
    const live = (await runner.listDockerWork()).filter(row => uuid.test(family(row.name)) && (!row.root || row.root === family(row.name)));
    const candidates = live.filter(row => !row.root || !row.uuid || !row.tool);
    const legacy = candidates.length ? await runner.listIsolationSessions(verbose) : [];
    const tasks = live.map(row => (row.root && row.uuid && row.tool ? row : legacyIdentity(row, legacy) || row)).filter(row => uuid.test(row.uuid) && uuid.test(row.root));
    const lookup = row => activeSessions.get(row.root) || [...activeSessions.values()].find(info => info.executionUuid === row.uuid && family(info.sessionId) === row.root);
    const missing = tasks.filter(row => !lookup(row));
    const receipts = eventsPath && missing.length ? await readReceipts(eventsPath, new Set(missing.map(row => row.root))) : new Map();
    const items = [];
    let incomplete = tasks.length !== live.length;
    for (const row of tasks) {
      const { root, uuid: executionUuid, id, name, state } = row;
      let info = lookup(row);
      const unique = tasks.filter(other => other.root === root || other.uuid === executionUuid).length === 1;
      if (!info && unique && receipts.has(root)) {
        info = adopt(row, receipts.get(root));
        if (info) trackSession(root, info, verbose);
      }
      const tracked = unique && info?.isolationBackend === 'docker' && info.executionUuid === executionUuid;
      if (tracked && !info.explicitResumePending && !info.launchPending) {
        info.observedContainerId = id;
        info.dockerContainerName = name;
      }
      const tool = tracked ? info.tool : row.tool;
      if (!QUEUE_TOOLS.includes(tool)) {
        incomplete = true;
        continue;
      }
      items.push({ containerId: id, sessionName: unique ? root : id, executionUuid: unique ? executionUuid : null, tool, source: 'docker', untracked: !tracked, isolationBackend: 'docker', url: tracked ? info.url : null, status: state === 'paused' ? 'paused' : 'executing', startTime: tracked ? info.startTime : null });
    }
    if (verbose) console.log('[docker] running task containers=' + items.length + ' untracked=' + items.filter(item => item.untracked).length + ' incomplete=' + incomplete);
    return { items, incomplete };
  }
  return () =>
    (pending ??= refresh()
      .catch(error => {
        if (verbose) console.warn('[docker] Task inventory failed', error.code || error.name);
        return { items: [], incomplete: true };
      })
      .finally(() => {
        pending = null;
      }));
}
