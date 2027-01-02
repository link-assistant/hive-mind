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
  const step = data?.event === 'step_update' ? data.step_update : null;
  const item = data?.item || data?.part || data?.toolCall || step?.tool_info || data;
  const name = item?.name || item?.tool || item?.tool_name;
  const status = item?.state?.status ?? step?.state;
  const end = data?.type === 'item.completed' || data?.type === 'tool_result' || ['completed', 'error', 'DONE', 'FAILED'].includes(status);
  const start = !end && (data?.type === 'item.started' || data?.type === 'tool_use' || (step?.tool_info && status === 'RUNNING'));
  const input = item?.input || item?.arguments || item?.parameters || item?.state?.input;
  const command = item?.type === 'command_execution' ? item.command : ['Bash', 'bash', 'shell', 'run_shell_command', 'run_command'].includes(name) ? input?.command : null;
  const raw = typeof command === 'string' ? command.trim() : '';
  const cmd = /^(?:\/\S+\/)?(?:ba|z)?sh -l?c (['"])(.*)\1$/.exec(raw)?.[2] ?? raw;
  const seconds = /^sleep (\d+(?:\.\d+)?)([smh]?)$/.exec(cmd);
  const sleep = Boolean(seconds || name === 'mcp__clock__sleep' || (name === 'sleep' && (item.server === 'clock' || (item.type === 'tool_call' && !item.server))));
  const duration = seconds ? Number(seconds[1]) * ({ h: 3600000, m: 60000 }[seconds[2]] || 1000) : (input?.duration_ms ?? item?.duration_ms);
  const ci = /^gh (?:run (?:view|watch|list)|pr checks)(?: [\w.,/=-]+)*$/.test(cmd);
  const run = Number(/^gh run (?:view|watch) (\d+)(?: |$)/.exec(cmd)?.[1]);
  return { start, end, sleep, call: item?.callID ?? item?.call_id ?? item?.tool_use_id ?? item?.tool_id ?? item?.id ?? step?.step_index, duration, ci: ci && item?.status !== 'failed' && !item?.exit_code, run: Number.isSafeInteger(run) && run > 0 ? run : undefined };
}

export function createWorkerCheckpoint(probe, emit, now = Date.now) {
  const id = randomUUID();
  const sleeps = new Map();
  // Initial Git and launcher observations are independent of agent startup.
  let activity,
    intent,
    wait,
    git = {},
    pending,
    closed = false;
  const iso = ms => new Date(ms).toISOString();
  const publish = () => {
    if (closed) return;
    const record = { id, ...git, at: iso(now()), ...(activity != null && { activity: iso(activity) }), ...wait };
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
      if (['assistant', 'user'].includes(data?.type) && Array.isArray(data.message?.content)) {
        for (const block of data.message.content) {
          if (block?.type === (data.type === 'assistant' ? 'tool_use' : 'tool_result')) this.observe(block, progress);
        }
        if (progress) {
          const first = activity == null;
          activity = now();
          if (first) publish();
        }
        return;
      }
      const { start, end, sleep, call, duration, ci, run } = action(data);
      if (!start && !progress && !end) return;
      const first = activity == null && (progress || start);
      if (progress || start) activity = now();
      if (first && !sleep) publish();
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
      if (end && (call != null || sleep) && sleeps.delete(call)) {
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
      .catch(() => {
        console.warn('Worker checkpoint log failed. Writing the public checkpoint to stderr.');
        console.warn(line);
      })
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
