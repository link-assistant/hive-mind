import { normalizeCliArgs } from '../cli/argument-normalization.mjs';
import { FIX_MODES, parseFixRepository } from '../cli/fix/args.mjs';
import { canonicalizeGitHubUrl } from '../github/urls/url-parser.mjs';

const operations = new Set(['solve', 'task', ...FIX_MODES.map(({ mode }) => mode)]);

// A tool alias chooses the executor, not the work. Older snapshots have
// command + argv only, while remote views deliberately omit raw arguments.
export function taskOperation({ operation, command, args } = {}) {
  if (operations.has(operation)) return operation;
  if (command === 'task') return 'task';
  if (command !== 'fix') return 'solve';
  const flags = normalizeCliArgs(args);
  return FIX_MODES.find(({ flag }) => flags.includes(flag))?.mode ?? 'ci-cd';
}

export function taskKey(url, operation = 'solve') {
  if (!url) return null;
  const target = parseFixRepository(url)?.url ?? canonicalizeGitHubUrl(url);
  return target.toLowerCase().replace(/\.git$/, '') + '\0' + operation;
}
