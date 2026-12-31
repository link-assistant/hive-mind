// Disposable worker entrypoint. Use only synthetic operator configuration.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { runCodexCapabilityPreflight } from '../../src/lib/agents/codex/capability-preflight.mjs';
import { verifyAdmission } from '../issue-4452-admission.mjs';
import { inspectRuntime } from '../issue-4452-codex-runtime.mjs';

const baseCodexHome = join(process.env.HOME, '.codex');
const projectDir = join(process.env.HOME, 'fixture');
const key = 'max_concurrent_threads_per_session';
assert.ok(process.env.HIVE_MIND_PARENT_SESSION_ID);
assert.equal(await readFile(join(baseCodexHome, '.hive-mind-auth/auth.json'), 'utf8'), '{}');
await mkdir(projectDir);
const preflight = async recovery =>
  runCodexCapabilityPreflight({
    owner: 'owner',
    repo: 'example',
    baseCodexHome,
    projectDir,
    env: { ...process.env, HIVE_MIND_CODEX_SYSTEM_SKILLS: '1', ...(recovery && { HIVE_MIND_KILL_RECOVERY: '1' }) },
    // Keep capability discovery offline. Config, mounts, runtime and scheduler are real.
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
for (const recovery of [false, true]) {
  const task = await preflight(recovery);
  try {
    assert.equal(task.codexHome, join(baseCodexHome, '.hive-mind-execution'));
    const text = await readFile(join(task.codexHome, 'config.toml'), 'utf8');
    assert.doesNotMatch(text, /private-role/);
    assert.deepEqual({ ...parse(text).agents }, { [key]: 256 });
    assert.deepEqual(await inspectRuntime(task.codexHome, process.env.HIVE_MIND_CODEX_BINARY), { limit: 256, v2: undefined });
    await verifyAdmission(task.codexHome, { admitted: 5, resume: recovery, docker: true });
    if (!recovery) {
      // Reproduce the deployed projection in this disposable execution home.
      // The historical parent only made three calls. A fourth is a control.
      const stale = parse(text);
      assert.equal(stale.features.multi_agent_v2, true);
      delete stale.agents;
      await writeFile(join(task.codexHome, 'config.toml'), stringify(stale));
      await verifyAdmission(task.codexHome, { admitted: 3, reject: true, docker: true, legacy: true });
      console.log('Stock V2 advertised four slots without agents. Three children admitted, fourth refused, released slot reused.');
    }
  } finally {
    await task.dispose();
  }
}
console.log('Docker stock worker verified 256 after projection and regeneration, including resume');

// Use only the synthetic config copied into this disposable worker.
// Keep the same history authority across all three policy changes.
const projected = join(baseCodexHome, 'config.toml');
const backup = await readFile(projected, 'utf8');
assert.equal(parse(backup).agents[key], 256);
try {
  for (const limit of [2, 256]) {
    await writeFile(projected, stringify({ features: { multi_agent_v2: true }, agents: { ...(limit === 2 && { max_threads: 2 }), custom: { config_file: 'private-role.toml' } } }));
    const task = await preflight(true);
    try {
      assert.equal(task.codexHome, join(baseCodexHome, '.hive-mind-execution'));
      assert.deepEqual(task.agentLimit, { limit, source: limit === 2 ? 'operator' : 'default' });
      const scoped = parse(await readFile(join(task.codexHome, 'config.toml'), 'utf8'));
      assert.deepEqual({ ...scoped.agents }, { [key]: limit });
      assert.deepEqual(await inspectRuntime(task.codexHome, process.env.HIVE_MIND_CODEX_BINARY), { limit, v2: undefined });
      if (limit === 2) await verifyAdmission(task.codexHome, { admitted: 2, reject: true, docker: true });
    } finally {
      await task.dispose();
    }
  }
} finally {
  await writeFile(projected, backup);
}
console.log('Same worker admitted two under the legacy override, refused the third, reused a slot and restored the default in a clean profile.');
