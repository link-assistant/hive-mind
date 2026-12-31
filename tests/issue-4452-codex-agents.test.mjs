/** @hive-mind-test-suite default */
import { runAdmissionProbe, verifyAdmission } from '../experiments/issue-4452-admission.mjs';
import { inspectRuntime } from '../experiments/issue-4452-codex-runtime.mjs';
import { describeAgentLimit, readAgentLimit } from '../src/lib/agents/codex/agent-limit-log.mjs';
import { agentLimit, routedAgentEnv, withAgentLimit } from '../src/lib/agents/codex/agent-limit.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { runCodexCapabilityPreflight } from '../src/lib/agents/codex/capability-preflight.mjs';
import { pinFormalAiCodexHome } from '../src/lib/agents/codex/runtime/formal-ai.mjs';
import { planToolProviderProjection } from '../src/lib/agents/tools/runtime/provider-projection.mjs';
import { readAttemptEvidence, summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

const key = 'max_concurrent_threads_per_session';
const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseCodexHome = join(root, '.codex');
  const projectDir = join(root, 'project');
  await mkdir(baseCodexHome);
  await mkdir(projectDir);
  await writeFile(join(baseCodexHome, 'auth.json'), '{}');
  const run = (env = {}) =>
    runCodexCapabilityPreflight({
      owner: 'owner',
      repo: 'example',
      projectDir,
      baseCodexHome,
      env: { HOME: root, HIVE_MIND_CODEX_SYSTEM_SKILLS: '1', ...env },
      runCommand: async ({ args, env }) => {
        if (args[0] === 'plugin') return { code: 0, stdout: '{"installed":[],"available":[]}' };
        assert.equal(args[0], 'debug');
        const dir = join(env.CODEX_HOME, 'skills', '.system');
        await mkdir(join(dir, 'imagegen'), { recursive: true });
        await writeFile(join(dir, '.codex-system-skills.marker'), 'system-fixture-v1\n');
        const file = join(dir, 'imagegen', 'SKILL.md');
        await writeFile(file, '---\nname: imagegen\n---\n');
        const text = ['<skills_instructions>', '## Skills', '### Available skills', '- imagegen: Fixture skill. (file: ' + file + ')', '</skills_instructions>'].join('\n');
        return { code: 0, stdout: JSON.stringify({ text }) };
      },
    });
  return { root, baseCodexHome, run };
};
const config = async home => parse(await readFile(join(home, 'config.toml'), 'utf8'));

test('fresh and recovered scopes use 256 spawned threads with the primary outside the limit', async t => {
  const { run } = await fixture(t);
  for (const env of [{}, { HIVE_MIND_KILL_RECOVERY: '1' }]) {
    const task = await run(env);
    const limit = (await config(task.codexHome)).agents?.[key];
    assert.equal(limit, 256);
    if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1') assert.deepEqual(await inspectRuntime(task.codexHome), { limit: 256, v2: undefined });
    if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1' && process.env.HIVE_MIND_CODEX_BINARY) await verifyAdmission(task.codexHome, { admitted: 5, resume: Boolean(env.HIVE_MIND_KILL_RECOVERY) });
    assert.equal(task.agentLimit.source, 'default');
    // Simulate admission and release. No processes, memory reservations or real agents.
    const open = new Set(['primary']);
    const admit = id => open.size - 1 < limit && open.add(id);
    assert.equal(open.size, 1);
    for (let i = 1; i <= 256; i++) assert.ok(admit(i));
    assert.equal(admit(257), false);
    open.delete(42);
    assert.ok(admit(257));
    assert.equal(open.size, 257);
    await task.dispose();
  }
});

test('the operator can set a public two-child ceiling independent of the V2 default', async t => {
  const { run, baseCodexHome } = await fixture(t);
  await writeFile(join(baseCodexHome, 'config.toml'), '[agents]\n' + key + ' = 2\n');
  const task = await run();
  assert.deepEqual(task.agentLimit, { limit: 2, source: 'operator' });
  assert.equal((await config(task.codexHome)).agents[key], 2);
  if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1') assert.deepEqual(await inspectRuntime(task.codexHome), { limit: 2, v2: undefined });
  if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1' && process.env.HIVE_MIND_CODEX_BINARY) await verifyAdmission(task.codexHome, { admitted: 2, reject: true });
  await task.dispose();
});

test('nested Docker workers and router retain the override without projecting roles or credentials', async t => {
  const { root, baseCodexHome } = await fixture(t);
  await writeFile(join(baseCodexHome, 'config.toml'), '[agents]\n' + key + ' = 12\n[agents.custom]\nconfig_file = "private.toml"\n');
  const options = { tool: 'codex', homeDir: root, env: { CODEX_HOME: join(root, 'nested'), HIVE_MIND_PARENT_CODEX_HOME: baseCodexHome, OPENAI_API_KEY: 'private' } };
  const direct = await planToolProviderProjection(options);
  assert.deepEqual({ ...parse(direct.copies[0].content).agents }, { [key]: 12 });
  const routed = await planToolProviderProjection({ ...options, useRouter: true });
  assert.deepEqual(routed, { copies: [], envNames: ['HIVE_MIND_CODEX_SPAWN_LIMIT'], env: { HIVE_MIND_CODEX_SPAWN_LIMIT: '12' } });
  for (const plan of [direct, routed]) {
    const worker = await fixture(t);
    if (plan.copies.length) await writeFile(join(worker.baseCodexHome, 'config.toml'), plan.copies[0].content);
    const task = await worker.run({ ...plan.env, HIVE_MIND_KILL_RECOVERY: '1' });
    assert.deepEqual({ ...(await config(task.codexHome)).agents }, { [key]: 12 });
    assert.equal(task.agentLimit.source, plan === direct ? 'operator' : 'forwarded');
    if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1') assert.deepEqual(await inspectRuntime(task.codexHome), { limit: 12, v2: undefined });
    if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1' && process.env.HIVE_MIND_CODEX_BINARY) await verifyAdmission(task.codexHome, { admitted: 5 });
    await task.dispose();
  }
});

test('manager records the worker ceiling and separate V2 constraint after Formal AI replaces the provider', async t => {
  const { root, run, baseCodexHome } = await fixture(t);
  await writeFile(join(baseCodexHome, 'config.toml'), '[agents]\nmax_threads=12\n[features.multi_agent_v2]\n' + key + '=4\n');
  const task = await run();
  if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1') assert.deepEqual(await inspectRuntime(task.codexHome), { limit: 12, v2: 4 });
  if (process.env.HIVE_MIND_CODEX_RUNTIME_PROBE === '1' && process.env.HIVE_MIND_CODEX_BINARY) await verifyAdmission(task.codexHome, { admitted: 3, reject: true });
  const formal = join(root, 'formal');
  await mkdir(formal);
  await writeFile(join(formal, 'config.toml'), 'model_provider = "formal"\n');
  await pinFormalAiCodexHome({ toolInvocation: { formalAi: true, env: { CODEX_HOME: formal } }, capabilityPreflight: task });
  const result = await config(task.codexHome);
  assert.equal(result.model_provider, 'formal');
  assert.deepEqual({ ...result.agents }, { [key]: 12 });
  assert.equal(result.features.multi_agent_v2[key], 4);
  const line = describeAgentLimit(task.agentLimit);
  const summary = summarizeTaskEvidence({ available: true, text: '2026-12-27T10:00:00Z [INFO] ' + line }, {});
  assert.deepEqual(summary.codexAgentLimit, { limit: 12, source: 'operator', v2SpawnLimit: 3 });
  await task.dispose();
});

test('refuse invalid operator limits before starting a worker', async t => {
  const { root, baseCodexHome, run } = await fixture(t);
  await writeFile(join(baseCodexHome, 'config.toml'), '[agents]\n' + key + '=0\n');
  await assert.rejects(run(), /positive integer/);
  await assert.rejects(planToolProviderProjection({ tool: 'codex', homeDir: root, env: {} }), /positive integer/);
});

test('long task reports retain scoped startup evidence and prefer newer settings on restart', async t => {
  const { root } = await fixture(t);
  const file = join(root, 'worker.log');
  const old = describeAgentLimit({ limit: 10, source: 'operator' }) + '\n';
  const start = describeAgentLimit({ limit: 256, source: 'default' }) + '\n';
  const tail = 'line\n'.repeat(50);
  await writeFile(file, old + start + tail);
  const excerpt = await readAttemptEvidence(file, old.length, Infinity, 96);
  assert.equal(excerpt.bounded, true);
  assert.equal(summarizeTaskEvidence(excerpt, {}).codexAgentLimit.limit, 256);
  await writeFile(file, old + start + tail + old);
  const latest = await readAttemptEvidence(file, old.length, Infinity, 96);
  assert.equal(summarizeTaskEvidence(latest, {}).codexAgentLimit.limit, 10);
  assert.equal(summarizeTaskEvidence(await readAttemptEvidence(file, old.length + start.length, old.length + start.length + tail.length, 96), {}).codexAgentLimit, undefined);
});

test('malformed Codex settings cannot silently restore the default ceiling or erase a feature switch', () => {
  for (const text of ['agents=false', 'agents=[]', 'features="bad"', 'features.multi_agent_v2=12', 'agents=2026-01-01']) {
    assert.throws(() => routedAgentEnv(text, {}), /table/);
    assert.throws(() => withAgentLimit(text, { limit: 3 }), /table/);
  }
  assert.throws(() => routedAgentEnv('[agents', {}), /malformed TOML/);
  assert.throws(() => routedAgentEnv('[agents]\nmax_threads=2\n' + key + '=3', {}), /Conflicting/);
  for (const value of ['9007199254740992', '3.2', '-1', '0', 'true']) {
    for (const name of ['HIVE_MIND_CODEX_SPAWN_LIMIT', 'HIVE_MIND_CODEX_V2_THREAD_LIMIT']) assert.throws(() => agentLimit({}, { [name]: value }), /integer|forwarded/);
  }
  const policy = agentLimit({ features: { multi_agent_v2: false } });
  assert.equal(parse(withAgentLimit('features.multi_agent_v2=false', policy)).features.multi_agent_v2, false);
  assert.throws(() => withAgentLimit('features.multi_agent_v2=false', { limit: 3, v2SpawnLimit: 1 }), /conflict/i);
  for (const line of ['spawned_agents=2 source=unknown', 'spawned_agents=9007199254740992 source=operator', 'spawned_agents=2 source=default v2_spawned_agents=9007199254740992']) assert.equal(readAgentLimit('[HIVE-MIND CODEX] ' + line), undefined);
});

test('stock admission and runtime probes stop late plugin writers before cleanup', { skip: process.platform !== 'linux' }, async t => {
  const { root } = await fixture(t);
  const binary = join(root, 'probe');
  await writeFile(
    binary,
    `#!/bin/sh
(sleep 0.5 && echo late >> "$HOME/plugin-writes") </dev/null >/dev/null 2>&1 &
if [ "$1" = exec ]; then
  echo '{"type":"thread.started","thread_id":"mock"}'
  echo '{"type":"turn.completed"}'
else
  read -r request
  echo '{"id":1,"result":{}}'
  read -r request
  echo '{"id":2,"result":{"config":{"agents":{"max_concurrent_threads_per_session":5}}}}'
fi
`,
    { mode: 0o755 }
  );
  assert.equal(await runAdmissionProbe(root, ['primary'], binary), 'mock');
  assert.equal((await inspectRuntime(root, binary)).limit, 5);
  await new Promise(resolve => setTimeout(resolve, 650));
  await assert.rejects(readFile(join(root, 'plugin-writes')), { code: 'ENOENT' });
});

test('universal-translator #99 records three real children, no fourth attempt and a later independent OOM', async t => {
  const { agentActivity, inspectCodexParents } = await import('../src/hive-manager/task/lib/codex-agents.mjs');
  const id = '01a2c990-7900-7862-9043-14897c5b384c';
  const edges = [1, 2, 3].map(n => ({ child_thread_id: id.slice(0, -1) + n, status: 'open' }));
  const sample = agentActivity(id, edges, { limit: 256 }, true);
  const send = (type, payload, time = '01:10:00') => sample.observe({ type, payload, timestamp: '2026-12-31T' + time + 'Z' });
  send('session_meta', { id });
  send('response_item', { type: 'message', role: 'developer', content: [{ text: '<multi_agent_role>\nThere are 4 available concurrency slots, meaning that up to 4 agents can be active at once, including you.\n</multi_agent_role>' }] });
  const activity = (edge, kind, time) => send('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', kind, agent_thread_id: edge.child_thread_id } }, time);
  for (const edge of edges) {
    const invoke = { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', call_id: edge.child_thread_id, arguments: 'private' };
    send('response_item', invoke);
    send('response_item', invoke);
    activity(edge, 'started');
  }
  assert.equal(sample.summary().running, 3);
  for (const edge of edges) activity(edge, 'completed', '01:10:57');
  for (let n = 0; n < 3; n++) send('event_msg', { type: 'turn_aborted' }, '06:43:39');
  const result = sample.summary();
  assert.deepEqual([result.slots, result.observedSpawnLimit, result.attempts, result.accepted, result.refusals, result.open, result.running, result.completed, result.peak], [4, 3, 3, 3, 0, 3, 0, 3, 3]);
  assert.equal(result.lastEndedAt, '2026-12-31T01:10:57.000Z');
  assert.match(result.conflicts[0], /restart/);
  assert.doesNotMatch(JSON.stringify(result), /private|oom/i);
  sample.truncate();
  assert.equal(sample.summary().running, null);
  assert.equal(sample.summary().refusals, null);
  const { root } = await fixture(t);
  assert.deepEqual(await inspectCodexParents([id, id], {}, { home: root }), [{ parent: '01a2c990', coverage: 'unknown' }]);
});

test('collection exposes safe scope and forwarding conflicts without copying paths, nested output or role data', async t => {
  const { describeAgentScope } = await import('../src/lib/agents/codex/agent-limit-log.mjs');
  const { collectTaskEvidence } = await import('../src/hive-manager/task/lib/inspection.mjs');
  const { root } = await fixture(t);
  const logPath = join(root, 'worker.log');
  const uuid = '0f707297-2874-44d2-a083-270f24f138a8';
  const id = '01a2c990-7900-7862-9043-14897c5b384c';
  const scope = describeAgentScope('/private/.codex/.hive-mind-execution', { HIVE_MIND_CODEX_SPAWN_LIMIT: '2', HIVE_MIND_CODEX_V2_THREAD_LIMIT: '4' });
  await writeFile(logPath, [scope, describeAgentLimit({ limit: 256, source: 'operator' }), '📌 Session ID: ' + id, 'fixture 📌 Session ID: ' + uuid, ''].join('\n'));
  const { evidence } = await collectTaskEvidence([{ uuid, logPath, status: 'executed', exitCode: 0 }], { uuid });
  const info = evidence.codexAgents;
  assert.equal(info.forwardingConflict, true);
  assert.equal(info.forwarded, 2);
  assert.equal(info.configured, 256);
  assert.equal(info.executionHome, '~/.codex/.hive-mind-execution');
  assert.equal(info.source, 'operator');
  assert.deepEqual(
    info.parents.map(p => p.parent),
    ['01a2c990']
  );
  assert.doesNotMatch(JSON.stringify(info), /private/);
});

test('collection refuses history views, changed schemas, linked rollouts and foreign identities', async t => {
  const { inspectCodexParents } = await import('../src/hive-manager/task/lib/codex-agents.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { symlink, unlink } = await import('node:fs/promises');
  const { root, baseCodexHome } = await fixture(t);
  const id = '01a2c990-7900-7862-9043-14897c5b384c';
  const dbDir = join(baseCodexHome, '.hive-mind-sqlite');
  const dir = join(baseCodexHome, 'sessions', '2026', '12', '31');
  await mkdir(dbDir);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-12-31T01-10-00-' + id + '.jsonl');
  const rows = [
    { type: 'session_meta', payload: { id } },
    { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'private' } },
  ]
    .map(x => JSON.stringify(x) + '\n')
    .join('');
  const collect = async () => (await inspectCodexParents([id], { limit: 256 }, { home: root }))[0];
  const db = new DatabaseSync(join(dbDir, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT); CREATE TABLE edges (parent_thread_id TEXT, child_thread_id TEXT,status TEXT); CREATE VIEW thread_spawn_edges AS SELECT * FROM edges');
  db.prepare('INSERT INTO threads VALUES (?,?)').run(id, file);
  await writeFile(file, rows);
  assert.equal((await collect()).coverage, 'unknown');
  db.exec('DROP VIEW thread_spawn_edges; ALTER TABLE edges RENAME TO thread_spawn_edges');
  assert.equal((await collect()).attempts, 1);
  await writeFile(file, rows.replace(id, 'other'));
  assert.equal((await collect()).coverage, 'unknown');
  await unlink(file);
  await writeFile(join(root, 'private'), rows);
  await symlink(join(root, 'private'), file);
  assert.equal((await collect()).coverage, 'unknown');
  db.exec('ALTER TABLE threads DROP COLUMN rollout_path');
  assert.equal((await collect()).coverage, 'unknown');
});
