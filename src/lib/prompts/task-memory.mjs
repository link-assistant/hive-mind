import { readCgroupMemory } from '../cli/solve/resource-diagnostics.mjs';
import { formatTaskMemory } from './memory-instruction.mjs';

export function withTaskMemory(prompt, snapshot, managed = Boolean(process.env.HIVE_MIND_PARENT_SESSION_ID)) {
  return formatTaskMemory(prompt, managed && snapshot === undefined ? readCgroupMemory() : snapshot, managed);
}
