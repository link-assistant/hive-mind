import { readCgroupMemory } from '../cli/solve/resource-diagnostics.mjs';

const gib = bytes => (Number.isFinite(bytes) ? (bytes / 1024 ** 3).toFixed(2) + ' GiB' : 'unknown');
const prefix = 'Task RAM limit ';

/** Refresh the system instruction at the adapter boundary, also on resume. */
export function withTaskMemory(prompt, snapshot, managed = Boolean(process.env.HIVE_MIND_PARENT_SESSION_ID)) {
  if (!managed) return prompt;
  const { limitBytes, currentBytes } = snapshot === undefined ? readCgroupMemory() || {} : snapshot || {};
  const known = Number.isFinite(limitBytes) && limitBytes > 0;
  const remaining = known && Number.isFinite(currentBytes) ? Math.max(0, limitBytes - currentBytes) : null;
  const percent = Number(process.env.HIVE_TASK_PERCENT);
  const capacity = Number(process.env.HIVE_TASK_CAPACITY) || (known && percent > 0 ? Math.round((limitBytes * 100) / percent) : null);
  const ratio = known && capacity >= limitBytes ? ' (' + ((100 * limitBytes) / capacity).toFixed(1) + '% of ' + gib(capacity) + ')' : '';
  const instruction = `${prefix}${gib(known ? limitBytes : null)}${ratio}, shared with all subprocesses. Current headroom ${gib(remaining)}. Run builds serially and tests in small batches.`;
  return [
    instruction,
    ...String(prompt || '')
      .split('\n')
      .filter(line => !line.startsWith(prefix)),
  ].join('\n');
}
