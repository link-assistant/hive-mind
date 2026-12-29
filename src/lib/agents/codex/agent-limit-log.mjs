// Manager inspection is used before npm ci. Keep log framing independent
// of the TOML parser and the rest of the Codex runtime.
export function describeAgentLimit(policy) {
  return '[HIVE-MIND CODEX] spawned_agents=' + policy.limit + ' source=' + policy.source + (policy.v2SpawnLimit == null ? '' : ' v2_spawned_agents=' + policy.v2SpawnLimit);
}

export function readAgentLimit(line) {
  const match = /^\[HIVE-MIND CODEX\] spawned_agents=([1-9]\d{0,15}) source=(default|operator|forwarded)(?: v2_spawned_agents=(\d{1,16}))?$/.exec(line);
  if (!match || !Number.isSafeInteger(Number(match[1])) || (match[3] && !Number.isSafeInteger(Number(match[3])))) return;
  return { limit: Number(match[1]), source: match[2], ...(match[3] && { v2SpawnLimit: Number(match[3]) }) };
}
