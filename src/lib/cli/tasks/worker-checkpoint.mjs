import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { WORKER_MARKER } from '../../sessions/worker-progress.mjs';
import { openWorkerGit } from '../../github/task/worker-git.mjs';

const current = new AsyncLocalStorage();
export function observeWorker(data, progress) {
  current.getStore()?.observe(data, progress);
}

// Recognize typed calls, never natural language or the output of a command.
function action(data) {
  const block = data?.type === 'assistant' && Array.isArray(data.message?.content) ? data.message.content.find(x => x?.type === 'tool_use') : null;
  const start = data?.type === 'item.started' || !!block || data?.type === 'tool_use';
  const item = data?.item || block || data?.part;
  const name = item?.name || item?.tool;
  const input = item?.input || item?.arguments || item?.state?.input;
  const command = item?.type === 'command_execution' ? item.command : ['Bash', 'bash', 'shell'].includes(name) ? input?.command : null;
  const raw = typeof command === 'string' ? command.trim() : '';
  const cmd = /^(?:\/\S+\/)?(?:ba|z)?sh -l?c (['"])(.*)\1$/.exec(raw)?.[2] ?? raw;
  const seconds = /^sleep (\d+(?:\.\d+)?)([smh]?)$/.exec(cmd);
  const duration = seconds ? Number(seconds[1]) * ({ h: 3600000, m: 60000 }[seconds[2]] || 1000) : (name === 'sleep' && item.server === 'clock') || name === 'mcp__clock__sleep' ? input?.duration_ms : 0;
  const ci = /^gh (?:run (?:view|watch|list)|pr checks)(?: [\w.,/=-]+)*$/.test(cmd);
  const run = Number(/^gh run (?:view|watch) (\d+)(?: |$)/.exec(cmd)?.[1]);
  return { start, duration, ci, run: Number.isSafeInteger(run) && run > 0 ? run : undefined };
}

export function createWorkerCheckpoint(probe, emit, now = Date.now) {
  const id = randomUUID();
  let activity = now(),
    intent,
    wait,
    git = {},
    pending,
    closed = false;
  const iso = ms => new Date(ms).toISOString();
  const publish = () => {
    if (closed) return;
    const record = { id, ...git, at: iso(now()), activity: iso(activity), ...wait };
    if (wait?.wait === 'ci' && intent?.run !== git.run) {
      delete record.ci;
      delete record.run;
    }
    emit(record);
  };
  const check = async () => {
    const target = wait?.wait === 'ci' || (intent && now() - intent.time <= 300000) ? intent?.run : undefined;
    const result = await probe(target);
    if (closed) return;
    if (result.local && git.local && result.local !== git.local) activity = now();
    git = { ...result, checked: iso(now()) };
    publish();
  };
  return {
    sample() {
      pending ??= check().finally(() => {
        pending = null;
      });
      return pending;
    },
    observe(data, progress) {
      const { start, duration, ci, run } = action(data);
      if (!start && !progress && data?.type !== 'item.completed') return;
      if (start && Number.isFinite(duration) && duration > 0 && duration <= 43200000) {
        const forCi = intent && now() - intent.time <= 300000;
        wait = { wait: forCi ? 'ci' : 'sleep', wake: iso(now() + duration) };
        activity = now();
        publish();
        return;
      }
      if (ci && (progress || start)) intent = { time: now(), run };
      else if (start || data?.item?.type === 'command_execution') intent = null;
      if (progress || start) activity = now();
      if (wait && (progress || start || data?.type === 'item.completed')) {
        wait = null;
        if (!ci) intent = null;
        publish();
      }
    },
    async stop() {
      closed = true;
      await pending;
    },
  };
}

export async function withWorkerCheckpoint(params, execute, readApi) {
  const controller = new AbortController();
  const probe = await openWorkerGit(params, controller.signal, readApi).catch(() => null);
  if (!probe) return execute();
  const writes = new Set();
  const worker = createWorkerCheckpoint(probe, record => {
    const line = WORKER_MARKER + JSON.stringify(record);
    if (!params.log) return console.log(line);
    const write = Promise.resolve()
      .then(() => params.log(line))
      .catch(() => {})
      .finally(() => writes.delete(write));
    writes.add(write);
  });
  const sample = () => worker.sample().catch(() => {});
  const timer = setInterval(sample, 120000);
  timer.unref();
  void sample();
  try {
    return await current.run(worker, execute);
  } finally {
    clearInterval(timer);
    controller.abort();
    await worker.stop().catch(() => {});
    await Promise.all(writes);
  }
}
