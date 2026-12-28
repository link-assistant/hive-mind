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
  const sleep = Boolean(seconds || name === 'mcp__clock__sleep' || (name === 'sleep' && (item.server === 'clock' || (item.type === 'tool_call' && !item.server))));
  const duration = seconds ? Number(seconds[1]) * ({ h: 3600000, m: 60000 }[seconds[2]] || 1000) : (input?.duration_ms ?? item?.duration_ms);
  const ci = /^gh (?:run (?:view|watch|list)|pr checks)(?: [\w.,/=-]+)*$/.test(cmd);
  const run = Number(/^gh run (?:view|watch) (\d+)(?: |$)/.exec(cmd)?.[1]);
  return { start, sleep, call: item?.id ?? item?.call_id, duration, ci: ci && item?.status !== 'failed' && !item?.exit_code, run: Number.isSafeInteger(run) && run > 0 ? run : undefined };
}

export function createWorkerCheckpoint(probe, emit, now = Date.now) {
  const id = randomUUID();
  const sleeps = new Map();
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
    if (wait?.wait === 'ci' && wait.run !== git.run) {
      delete record.ci;
      delete record.run;
    }
    emit(record);
  };
  const check = async () => {
    const target = wait?.wait === 'ci' ? wait.run : intent && now() - intent.time <= 300000 ? intent.run : undefined;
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
      const { start, sleep, call, duration, ci, run } = action(data);
      if (!start && !progress && data?.type !== 'item.completed') return;
      if (progress || start) activity = now();
      if (start && sleep) {
        const forCi = intent && now() - intent.time <= 300000;
        const known = Number.isFinite(duration) && duration > 0 && duration <= 43200000;
        const currentWait = { wait: forCi ? 'ci' : 'sleep', ...(forCi && { run: intent.run }), ...(known && { wake: iso(now() + duration) }) };
        sleeps.set(call, currentWait);
        wait = currentWait;
        publish();
        return;
      }
      if (ci && (progress || start)) intent = { time: now(), run };
      else if (start || data?.item?.type === 'command_execution') intent = null;
      if (!start && (call != null || sleep) && sleeps.delete(call)) {
        wait = [...sleeps.values()].at(-1);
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

  const writes = new Set();
  const worker = createWorkerCheckpoint(probe ?? (async () => ({})), record => {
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
