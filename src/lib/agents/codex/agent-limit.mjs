// The public setting counts spawned threads only. Codex 0.180's separate
// multi_agent_v2 setting counts the primary too. Keep both units explicit.
import { parse, stringify } from 'smol-toml';

const key = 'max_concurrent_threads_per_session';
const forwarded = 'HIVE_MIND_CODEX_SPAWN_LIMIT';
const forwardedV2 = 'HIVE_MIND_CODEX_V2_THREAD_LIMIT';
const defaultLimit = 256;

function checked(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Codex agent concurrency must be a positive integer');
  return value;
}

function forwardedNumber(value) {
  if (value === undefined) return;
  if (!/^[1-9]\d*$/.test(value)) throw new Error('Invalid forwarded Codex agent limit');
  return checked(Number(value));
}

export function agentLimit(config, env = {}) {
  const agents = config.agents || {};
  if (agents[key] !== undefined && agents.max_threads !== undefined) throw new Error('Conflicting Codex agent limits. Use only agents.' + key);
  const explicit = agents[key] ?? agents.max_threads;
  const inherited = forwardedNumber(env[forwarded]);
  const source = explicit !== undefined ? 'operator' : inherited !== undefined ? 'forwarded' : 'default';
  const limit = checked(explicit ?? inherited ?? defaultLimit);
  const total = config.features?.multi_agent_v2?.[key] ?? forwardedNumber(env[forwardedV2]);
  return { limit, source, ...(total !== undefined && { v2SpawnLimit: checked(total) - 1 }) };
}

function parseAgentConfig(text) {
  try {
    return parse(text, { integersAsBigInt: 'asNeeded' });
  } catch {
    throw new Error('Could not read Codex agent limits from malformed TOML');
  }
}

// Routed containers get numeric limits only. Never copy the host provider settings,
// credentials, role definitions or instructions to a routed home.
export function routedAgentEnv(text, env) {
  const policy = agentLimit(parseAgentConfig(text || ''), env);
  return {
    ...(policy.source !== 'default' && { [forwarded]: String(policy.limit) }),
    ...(policy.v2SpawnLimit != null && { [forwardedV2]: String(policy.v2SpawnLimit + 1) }),
  };
}

export function applyAgentLimit(config, policy) {
  config.agents = { [key]: policy.limit };
  if (policy.v2SpawnLimit != null) {
    config.features ??= {};
    config.features.multi_agent_v2 = { ...config.features.multi_agent_v2, [key]: policy.v2SpawnLimit + 1 };
  }
}

export function withAgentLimit(text, policy) {
  const config = parseAgentConfig(text);
  applyAgentLimit(config, policy);
  return stringify(config);
}

export function describeAgentLimit(policy) {
  return '[HIVE-MIND CODEX] spawned_agents=' + policy.limit + ' source=' + policy.source + (policy.v2SpawnLimit == null ? '' : ' v2_spawned_agents=' + policy.v2SpawnLimit);
}

export function readAgentLimit(line) {
  const match = /^\[HIVE-MIND CODEX\] spawned_agents=([1-9]\d{0,15}) source=(default|operator|forwarded)(?: v2_spawned_agents=(\d{1,16}))?$/.exec(line);
  if (!match || !Number.isSafeInteger(Number(match[1])) || (match[3] && !Number.isSafeInteger(Number(match[3])))) return;
  return { limit: Number(match[1]), source: match[2], ...(match[3] && { v2SpawnLimit: Number(match[3]) }) };
}
