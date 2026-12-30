import { cgroupBudget } from '../cli/solve/cgroup-budget.mjs';
const gib = bytes => (Number.isFinite(bytes) ? (bytes / 1024 ** 3).toFixed(2) + ' GiB' : 'unknown');
const prefix = 'Task RAM limit ';

/** Refresh the system instruction at the adapter boundary, also on resume. */
export function formatTaskMemory(prompt, snapshot, managed = Boolean(process.env.HIVE_MIND_PARENT_SESSION_ID)) {
  if (!managed) return prompt;
  const { limitBytes, headroom: remaining } = cgroupBudget(snapshot);
  const known = Number.isFinite(limitBytes) && limitBytes > 0;
  const percent = Number(process.env.HIVE_TASK_PERCENT);
  const capacity = Number(process.env.HIVE_TASK_CAPACITY) || (known && limitBytes === snapshot?.limitBytes && percent > 0 ? Math.round((limitBytes * 100) / percent) : null);
  const ratio = known && capacity >= limitBytes ? ' (' + ((100 * limitBytes) / capacity).toFixed(1) + '% of ' + gib(capacity) + ')' : '';
  const instruction = `${prefix}${gib(known ? limitBytes : null)}${ratio}, shared with all subprocesses. Current headroom ${gib(remaining)}. free and top may show host memory. Run builds serially with -j 1, apart from subagents, and tests in small batches.`;
  return [
    instruction,
    ...String(prompt || '')
      .split('\n')
      .filter(line => !line.startsWith(prefix)),
  ].join('\n');
}
