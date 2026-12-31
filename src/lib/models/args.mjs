/**
 * Shared `--model` extraction for command argument vectors.
 *
 * Issue #2146 requires the Formal AI container lifecycle to be driven by the
 * *model* a task will actually run with, not by the CLI tool it happens to use
 * (`--tool claude --model formal-ai` is a Formal AI task; `--tool claude
 * --model opus` is not). Three call sites already needed this parse, so it
 * lives in one place instead of being copied a fourth time.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 */

import { optionEnd } from '../cli/argument-normalization.mjs';
import { DEFAULT_TOOL } from '../agents/default-tool.mjs';

/**
 * Read the model requested by an argument vector.
 *
 * Accepts every spelling Hive Mind's commands accept: `--model <value>`,
 * `-m <value>`, and `--model=<value>`.
 *
 * @param {string[]} args - Raw argument vector.
 * @returns {string|null} The requested model, or null when none was given.
 */
export const getModelFromArgs = args => {
  const list = Array.isArray(args) ? args : [];
  const end = optionEnd(list);
  for (let index = 0; index < end; index += 1) {
    const arg = String(list[index] ?? '');
    if ((arg === '--model' || arg === '-m') && index + 1 < end) return list[index + 1];
    if (arg.startsWith('--model=')) return arg.substring('--model='.length);
  }
  return null;
};

/** Carry the master's explicit default to workers, even when they have different configs. */
export function applyCodexDeploymentDefault(args, tool = DEFAULT_TOOL, env = process.env) {
  const model = env.HIVE_MIND_DEFAULT_MODEL?.trim();
  if (tool !== 'codex' || !model || model.toLowerCase() === 'default') return;
  const end = optionEnd(args);
  for (let index = 0; index < end; index++) {
    const match = /^(--model|-m|--worker-model)(?:=(.*))?$/u.exec(args[index]);
    if (!match) continue;
    const [, name, inline] = match;
    if (inline?.toLowerCase() === 'default') args[index] = `${name}=${model}`;
    else if (inline === undefined && args[index + 1]?.toLowerCase() === 'default') args[index + 1] = model;
    return;
  }
  args.splice(end, 0, '--model', model);
}

export default { getModelFromArgs };
