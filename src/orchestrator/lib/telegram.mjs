import { EXIT_CODE_SOLVE_NO_CHANGES } from '../../lib/cli/solve/exit-codes.mjs';
import { escapeMarkdown } from '../../lib/telegram/messages/telegram-markdown.mjs';
import { routing } from './options.mjs';
import { connect, submit } from './client.mjs';

function remoteItem(item) {
  const startedAt = item.startedAt ? new Date(item.startedAt) : null;
  const createdAt = new Date(item.createdAt);
  return { ...item, startedAt, createdAt, sessionName: item.id, status: item.status === 'running' ? 'starting' : item.status, getWaitTime: () => (startedAt || Date.now()) - createdAt, sessionOutcome: item.status === 'completed' ? { exitCode: item.exitCode, noChanges: item.exitCode === EXIT_CODE_SOLVE_NO_CHANGES } : null };
}

// A read-only snapshot for the existing localized renderers and dependency
// lookups. Never insert remote entries into the live consumer or state store.
export function queueView(local, remote, remoteOnly = false) {
  const view = Object.create(local);
  view.orchestratorStatus = 'online (' + remote.processing.length + ' processing, ' + remote.pending.length + ' queued)';
  view.queues = Object.fromEntries(Object.entries(local.queues).map(([tool, items]) => [tool, remoteOnly ? [] : [...items]]));
  view.processing = new Map(remoteOnly ? [] : local.processing);
  for (const item of remote.pending) (view.queues[item.tool] ??= []).push(remoteItem(item));
  for (const item of remote.processing) view.processing.set(item.id, remoteItem(item));
  view.findItemBySession = name => view.queue.find(item => item.id === name) || local.findItemBySession.call(view, name);
  view.findLaunchConflict = (url, targets = [], operation) => {
    // Two snapshots of a remote item have the same ID but different identities.
    const active = [...view.queue, ...view.processing.values()];
    return local.findLaunchConflict.call(
      view,
      url,
      targets.map(target => ({ item: active.find(item => item.id === target.item?.id) || target.item })),
      operation
    );
  };
  for (const key of ['completed', 'failed']) view[key] = [...(remoteOnly ? [] : local[key]), ...remote[key].map(remoteItem)];
  view.getExternalProcessingSnapshot = async () => {
    const work = remoteOnly ? { byTool: {}, items: [], paused: [] } : await local.getExternalProcessingSnapshot();
    const byTool = { ...work.byTool };
    for (const item of remote.processing) byTool[item.tool] = (byTool[item.tool] || 0) + 1;
    return { ...work, byTool, items: [...work.items, ...remote.processing] };
  };
  if (remote.operational.length) {
    const lines = remote.operational.map(item => `/${item.command} (${item.mode}) ${escapeMarkdown(item.url)}`).join('\n');
    for (const method of ['formatStatus', 'formatDetailedStatus']) view[method] = async options => (options?.strictTools ? local[method].call(view, options) : `${await local[method].call(view, options)}\n${lines}\n`);
  }
  return view;
}

export function telegramRouting(config, send = submit, open = connect) {
  const configured = config.useOrchestrator;
  async function enqueue(command, raw, dependency) {
    const { args, endpoint, mode } = routing(raw, configured, config.orchestratorMode);
    if (!endpoint) return null;
    // Only the operator can select a remote host. Never transmit a service
    // credential or locked arguments to an address from a chat message.
    if (!configured && endpoint !== 'local') throw new Error('Configure the remote address on hive-telegram-bot');
    const { task } = await send(endpoint, command, args, mode, dependency);
    return task;
  }
  return {
    enqueue,
    remoteOnly: Boolean(configured),
    async limits(locale, filters) {
      try {
        const client = await open(configured, false);
        return client ? await client.limits(locale, filters) : 'Orchestrator offline';
      } catch (error) {
        console.error(`[orchestrator] Limits unavailable: ${error.message}`);
        return '⚠️ Orchestrator unavailable';
      }
    },
    async view(local, endpoint = configured, strict = false) {
      try {
        const client = await open(endpoint || 'local', false);
        return client ? queueView(local, await client.snapshot(), Boolean(configured)) : local;
      } catch (error) {
        if (strict) throw error;
        console.error(`[orchestrator] Queue unavailable: ${error.message}`);
        const view = Object.create(local);
        view.orchestratorStatus = 'unavailable';
        for (const method of ['formatStatus', 'formatDetailedStatus']) view[method] = async options => `${configured ? '' : await local[method](options)}\n⚠️ Orchestrator unavailable`;
        return view;
      }
    },
    async delegate(command, raw, reply, dependency) {
      try {
        const task = await enqueue(command, raw, dependency);
        if (!task) return null;
        await reply(`📋 Orchestrator · /${command} · \`${task.id}\``);
        return { started: true };
      } catch (error) {
        await reply(`❌ Orchestrator · ${escapeMarkdown(error.message)}`);
        return { started: false };
      }
    },
  };
}
