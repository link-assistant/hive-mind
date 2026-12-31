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

export function describeAgentScope(home, env) {
  const number = value => (/^[1-9]\d{0,14}$/.test(value) ? value : 'unknown');
  return '[HIVE-MIND CODEX] execution_home=' + (home?.endsWith('/.codex/.hive-mind-execution') ? 'docker' : 'scoped') + ' forwarded=' + number(env.HIVE_MIND_CODEX_SPAWN_LIMIT) + ' v2_total=' + number(env.HIVE_MIND_CODEX_V2_THREAD_LIMIT);
}
export function readAgentScope(line) {
  const m = /^\[HIVE-MIND CODEX\] execution_home=(docker|scoped) forwarded=(unknown|[1-9]\d{0,14}) v2_total=(unknown|[1-9]\d{0,14})$/.exec(line);
  if (m) return { executionHome: m[1] === 'docker' ? '~/.codex/.hive-mind-execution' : 'isolated scope', forwarded: Number(m[2]) || null, forwardedV2Total: Number(m[3]) || null };
}
