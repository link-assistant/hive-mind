import { normalizeCliArgs, optionEnd } from '../../lib/cli/argument-normalization.mjs';

export const endpointOption = { type: 'string', description: 'Queue solves via an orchestrator at HOST:PORT, or start a local sidecar when no address is given' };
export const modeOption = { type: 'string', choices: ['paced', 'bulk', 'cli'], description: 'Run Hive through the orchestrator with paced or bulk submission, or as a separate CLI' };

// A bare switch must not consume the positional GitHub URL, even before it.
export function routing(raw, configured, defaultMode = 'paced') {
  const normalized = normalizeCliArgs(raw);
  const end = optionEnd(normalized);
  const values = normalized.slice(0, end);
  const args = [];
  let endpoint;
  let mode = defaultMode;
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (/^--(?:use-orchestrator|useOrchestrator)(?:=|$)/.test(arg)) {
      if (arg.includes('=')) endpoint = arg.slice(arg.indexOf('=') + 1);
      else if (/^(?:local|(?:https?:\/\/)?(?:\[[^\]]+\]|[\w.-]+):\d+(?:\/api\/(?:latest|v0))?\/?|https?:\/\/[\w.-]+(?:\/api\/(?:latest|v0))?\/?)$/.test(values[i + 1])) endpoint = values[++i];
      else endpoint = 'local';
      if (!endpoint) throw new Error('Empty orchestrator address');
    } else if (/^--(?:orchestrator-mode|orchestratorMode)(?:=|$)/.test(arg)) {
      mode = arg.includes('=') ? arg.split('=')[1] : values[++i];
    } else args.push(arg);
  }
  if (!modeOption.choices.includes(mode)) throw new Error('Expected --orchestrator-mode paced, bulk or cli');
  return { args: args.concat(normalized.slice(end)), endpoint: configured || endpoint, mode };
}

export function normalizeRouting(raw) {
  const { args, endpoint, mode } = routing(raw);
  const end = optionEnd(args);
  const options = [];
  if (raw.slice(0, optionEnd(raw)).some(arg => /^--(?:orchestrator-mode|orchestratorMode)(?:=|$)/.test(arg))) options.push(`--orchestrator-mode=${mode}`);
  return endpoint ? [...args.slice(0, end), ...options, `--use-orchestrator=${endpoint}`, ...args.slice(end)] : raw;
}
