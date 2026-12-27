/**
 * @hive-mind-test-suite default
 *
 * Regression coverage for issue #2094.
 *
 * Codex 0.144.6 treats a ChatGPT-authenticated `remote_plugin` catalog as the
 * authority for `openai-curated`. During prompt assembly it removes every
 * locally configured `*@openai-curated` plugin before merging remote installs.
 * `codex plugin list`, the scoped config, and the materialized cache can all be
 * healthy while the model still sees none of those plugin's skills.
 */

import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';

import { applyCodexCapabilityEnv, buildPluginCachePath, readMaterializedPluginSkills, runCodexCapabilityPreflight, setTomlTableBoolean, verifyCodexCapabilityExecutionCatalog } from '../src/lib/agents/codex/capability-preflight.mjs';
import { executeCodexCommand } from '../src/lib/agents/tools/codex.mjs';
import { getDockerIsolationAuthMounts } from '../src/lib/docker/isolation/index.mjs';
import { buildGeolocationEnv } from '../src/lib/prompts/geolocation-policy.mjs';

const VERSION = '5.1.3';
const SKILLS = ['brainstorming', 'dispatching-parallel-agents', 'executing-plans', 'finishing-a-development-branch', 'receiving-code-review', 'requesting-code-review', 'subagent-driven-development', 'systematic-debugging', 'test-driven-development', 'using-git-worktrees', 'using-superpowers', 'verification-before-completion', 'writing-plans', 'writing-skills'];
// Production builds the Codex base environment with the geolocation policy
// (issue #4023), so the fixture mirrors `codexBaseEnv` in src/lib/agents/tools/codex.mjs.
const CODEX_BASE_ENV = { PATH: '/bin', RUST_LOG: 'codex_core_plugins=trace,codex_core_skills=trace', HIVE_MIND_CODEX_SYSTEM_SKILLS: '1', ...buildGeolocationEnv({}) };

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const makeFixture = async ({ label, marketplace, operatorConfig = '[features]\nremote_plugin = true\nmulti_agent = true\n' }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), `issue-2094-${label}-`));
  const pluginId = `superpowers@${marketplace}`;
  const source = path.join(root, 'marketplace', 'plugins', 'superpowers');
  for (const skill of SKILLS) {
    await mkdir(path.join(source, 'skills', skill), { recursive: true });
    await writeFile(path.join(source, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
  }

  const baseCodexHome = path.join(root, '.codex');
  const projectDir = path.join(root, 'target-checkout');
  await mkdir(path.join(baseCodexHome, '.tmp', 'plugins'), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(baseCodexHome, '.tmp', 'plugins.sha'), 'fixture-sha\n');
  await writeFile(path.join(baseCodexHome, 'config.toml'), operatorConfig);
  await writeFile(path.join(baseCodexHome, 'auth.json'), '{"auth_mode":"chatgpt"}\n');

  return {
    root,
    source,
    pluginId,
    baseCodexHome,
    projectDir,
    entry: { pluginId, name: 'superpowers', source: { source: 'local', path: source } },
  };
};

const issueText = pluginId => `
Before writing code you must install ${pluginId}.
Then invoke superpowers:using-superpowers.
The workflow requires superpowers:test-driven-development.
`;

const removePluginBlock = (config, pluginId) => config.replace(new RegExp(`^\\[plugins\\."${escapeRegExp(pluginId)}"\\][^\\n]*(?:\\n(?!\\[)[^\\n]*)*`, 'gmu'), '').trimEnd();

// This models codex-rs/core-plugins/src/loader.rs at v0.144.6: the plugin CLI
// sees local enablement, but the prompt loader filters the reserved marketplace
// whenever ChatGPT auth activates the remote global catalog.
const makeCodex = fixture => {
  const calls = [];
  const runCommand = async ({ command, args, env, cwd }) => {
    calls.push({ command, args, env, cwd });
    if (command === 'gh' && args[2]?.endsWith('/comments')) return { stdout: '[]', stderr: '', code: 0 };
    if (command === 'gh') return { stdout: JSON.stringify({ title: 'Task', body: issueText(fixture.pluginId) }), stderr: '', code: 0 };
    if (command !== 'codex') throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);

    const codexHome = env.CODEX_HOME;
    const configPath = path.join(codexHome, 'config.toml');
    const cacheRoot = buildPluginCachePath({ codexHome, pluginId: fixture.pluginId });

    if (args[0] === 'plugin' && args[1] === 'add') {
      await cp(path.join(fixture.source, 'skills'), path.join(cacheRoot, VERSION, 'skills'), { recursive: true });
      const config = await readFile(configPath, 'utf8');
      if (!config.includes(`[plugins."${fixture.pluginId}"]`)) {
        await writeFile(configPath, `${config.trimEnd()}\n\n[plugins."${fixture.pluginId}"]\nenabled = true\n`);
      }
      return { stdout: JSON.stringify({ pluginId: fixture.pluginId }), stderr: '', code: 0 };
    }
    if (args[0] === 'plugin' && args[1] === 'remove') {
      await rm(cacheRoot, { recursive: true, force: true });
      const config = await readFile(configPath, 'utf8');
      await writeFile(configPath, `${removePluginBlock(config, fixture.pluginId)}\n`);
      return { stdout: JSON.stringify({ removed: fixture.pluginId }), stderr: '', code: 0 };
    }
    if (args[0] === 'plugin' && args[1] === 'list') {
      const config = await readFile(configPath, 'utf8');
      const installed = config.includes(`[plugins."${fixture.pluginId}"]`);
      return {
        stdout: JSON.stringify({
          installed: installed ? [{ ...fixture.entry, installed: true, enabled: true, version: VERSION }] : [],
          available: [fixture.entry],
        }),
        stderr: '',
        code: 0,
      };
    }
    if (args[0] === 'debug' && args[1] === 'prompt-input') {
      const config = await readFile(configPath, 'utf8');
      const auth = JSON.parse(await readFile(path.join(codexHome, 'auth.json'), 'utf8'));
      const remoteCatalogActive = auth.auth_mode === 'chatgpt' && !/^remote_plugin\s*=\s*false\s*$/mu.test(config);
      const reservedPluginFiltered = fixture.pluginId.endsWith('@openai-curated') && remoteCatalogActive;
      const { skills } = await readMaterializedPluginSkills({ codexHome, pluginId: fixture.pluginId });
      const exposed = reservedPluginFiltered ? [] : [...skills].sort();
      const core = path.join(codexHome, 'skills', '.system', 'imagegen', 'SKILL.md');
      await mkdir(path.dirname(core), { recursive: true });
      await writeFile(core, '---\nname: imagegen\n---\n');
      const rendered = [`- imagegen: Generate images. (file: ${core})`, ...exposed.map(skill => `- ${skill}: Skill. (file: ${path.join(cacheRoot, VERSION, 'skills', skill.slice(skill.indexOf(':') + 1), 'SKILL.md')})`)].join('\n');
      return { stdout: JSON.stringify({ text: `<skills_instructions>\n### Available skills\n${rendered}\n</skills_instructions>` }), stderr: '', code: 0 };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
  return { calls, runCommand };
};

const preflight = async ({ fixture, codex }) =>
  runCodexCapabilityPreflight({
    owner: 'CEHR2005',
    repo: 'GCS-TS',
    issueNumber: 3,
    projectDir: fixture.projectDir,
    baseCodexHome: fixture.baseCodexHome,
    runCommand: codex.runCommand,
    env: CODEX_BASE_ENV,
  });

// Reserved marketplace + ChatGPT auth: Hive must make the locally provisioned
// catalog authoritative inside the repository scope before probing the prompt.
{
  const fixture = await makeFixture({ label: 'reserved', marketplace: 'openai-curated' });
  const operatorConfigBefore = await readFile(path.join(fixture.baseCodexHome, 'config.toml'), 'utf8');
  const firstCodex = makeCodex(fixture);
  const first = await preflight({ fixture, codex: firstCodex });
  const scopedConfig = await readFile(path.join(first.codexHome, 'config.toml'), 'utf8');

  assert.match(scopedConfig, /^remote_plugin\s*=\s*false\s*$/mu, 'the scoped home disables the conflicting remote catalog');
  assert.match(scopedConfig, /multi_agent\s*=\s*true/u, 'unrelated feature settings survive the scoped override');
  assert.match(scopedConfig, /\[plugins\."superpowers@openai-curated"\]/u, 'the local curated plugin remains enabled');
  assert.equal((await readMaterializedPluginSkills({ codexHome: first.codexHome, pluginId: fixture.pluginId })).skills.size, 14, 'the regression carries the same complete 14-skill payload as production');
  assert.equal(await readFile(path.join(fixture.baseCodexHome, 'config.toml'), 'utf8'), operatorConfigBefore, 'the operator config is never mutated');
  assert(
    firstCodex.calls.filter(call => call.command === 'codex' && !call.args.includes('--available')).every(call => call.env.CODEX_HOME === first.codexHome),
    'install, verification, and prompt probing use the same scoped home'
  );
  assert(
    firstCodex.calls.filter(call => call.command === 'codex').every(call => call.env.RUST_LOG === 'codex_core_plugins=trace,codex_core_skills=trace'),
    'loader diagnostics use the same sanitized environment as execution'
  );
  assert.deepEqual([...new Set(firstCodex.calls.filter(call => call.command === 'codex').map(call => call.cwd))], [fixture.projectDir], 'catalog lookup, installation, and prompt probing use the solver checkout cwd');
  const intendedExecEnv = applyCodexCapabilityEnv(CODEX_BASE_ENV, first);
  const promptProbeEnv = firstCodex.calls.find(call => call.args[0] === 'debug' && call.args[1] === 'prompt-input').env;
  assert.deepEqual(intendedExecEnv, promptProbeEnv, 'the actual codex exec receives the exact environment verified by prompt-input');
  let actualExecOptions;
  const fakeDollar = options => {
    actualExecOptions = options;
    return () => ({
      async *stream() {
        yield { type: 'stdout', data: Buffer.from(['{"type":"thread.started","thread_id":"issue-2094-env"}', '{"type":"turn.started"}', '{"type":"item.completed","item":{"id":"message","type":"agent_message","text":"Capability environment verified."}}', '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'].join('\n')) };
        yield { type: 'exit', code: 0 };
      },
    });
  };
  const execution = await executeCodexCommand({
    tempDir: fixture.projectDir,
    branchName: 'issue-2094-regression',
    prompt: 'Verify the capability environment.',
    systemPrompt: '',
    argv: { model: 'gpt-5.5', verbose: false },
    log: async () => {},
    formatAligned: (icon, label, value = '') => `${icon} ${label} ${value}`,
    getResourceSnapshot: async () => ({ memory: 'Mem:\n  100 MB available', load: '0.00' }),
    forkedRepo: null,
    feedbackLines: [],
    codexPath: 'codex',
    $: fakeDollar,
    owner: null,
    repo: null,
    prNumber: null,
    capabilityPreflight: { ...first, codexBaseEnv: CODEX_BASE_ENV },
    calculatePricing: async () => null,
    verifyCapabilityExecutionCatalog: options => verifyCodexCapabilityExecutionCatalog({ ...options, runCommand: firstCodex.runCommand }),
  });
  assert.equal(execution.success, true);
  assert.equal(actualExecOptions.cwd, fixture.projectDir, 'codex exec uses the same target checkout as preflight');
  assert.deepEqual(actualExecOptions.env, promptProbeEnv, 'executeCodexCommand receives exactly the environment verified by prompt-input');
  // Docker execution shares auth and canonical history/locks with the
  // task; the operator home (and with it the repaired repository scope) stays
  // per container, so the scope is rebuilt from the image defaults every task.
  const sharedPaths = ['.codex/sessions', '.codex/archived_sessions', '.codex/thread-writer-locks', '.codex/rollout-migrations', '.codex/.hive-mind-sqlite', '.codex/.hive-mind-audit', '.codex/.hive-mind-auth'];
  const dockerMounts = await getDockerIsolationAuthMounts({ tool: 'codex', homeDir: fixture.root, env: {}, existsSync: candidate => sharedPaths.some(entry => candidate === path.join(fixture.root, entry)) });
  assert.deepEqual(
    dockerMounts,
    sharedPaths.map(entry => ({ source: path.join(fixture.root, entry), target: `/home/box/${entry}` })),
    'Docker execution mounts only the shared Codex state directories'
  );
  assert.equal(path.dirname(first.codexHome), path.join(path.dirname(fixture.baseCodexHome), '.hive-mind', 'codex-tasks', 'CEHR2005', 'GCS-TS'), 'task discovery lives outside the mounted operator tool home');

  // A continued/restarted task refreshes operator settings and rematerializes
  // the selected provider after sanitizing the repository scope.
  const secondCodex = makeCodex(fixture);
  const second = await preflight({ fixture, codex: secondCodex });
  assert.notEqual(second.codexHome, first.codexHome);
  assert.deepEqual(second.repairs, [`install:${fixture.pluginId}`], 'a fresh process rebuilds selected plugin state');
  assert(
    secondCodex.calls.some(call => call.args[1] === 'add'),
    'continued execution starts from a clean provider cache'
  );
  assert.match(await readFile(path.join(second.codexHome, 'config.toml'), 'utf8'), /^remote_plugin\s*=\s*false\s*$/mu);

  await rm(fixture.root, { recursive: true, force: true });
}

// `remote_plugin` is enabled by default in this Codex family, so an operator
// config without a [features] table needs an explicit scoped table too.
{
  const fixture = await makeFixture({ label: 'default-feature', marketplace: 'openai-curated', operatorConfig: 'model = "gpt-5"\n' });
  const codex = makeCodex(fixture);
  const result = await preflight({ fixture, codex });
  const scopedConfig = await readFile(path.join(result.codexHome, 'config.toml'), 'utf8');

  const parsed = parse(scopedConfig);
  assert.equal(parsed.features.remote_plugin, false, 'the scoped override is explicit when the stable feature was implicit');
  assert.equal(parsed.model, 'gpt-5', 'top-level operator settings survive insertion of the feature table');

  await rm(fixture.root, { recursive: true, force: true });
}

// Personal marketplace selection still disables unrelated remote/account sync;
// the explicitly selected local provider remains available.
{
  const fixture = await makeFixture({ label: 'personal', marketplace: 'personal' });
  const codex = makeCodex(fixture);
  const result = await preflight({ fixture, codex });
  const scopedConfig = await readFile(path.join(result.codexHome, 'config.toml'), 'utf8');

  assert.match(scopedConfig, /^remote_plugin\s*=\s*false\s*$/mu, 'all repository scopes block unrequested remote cache rehydration');
  assert.match(scopedConfig, /\[plugins\."superpowers@personal"\]/u);

  await rm(fixture.root, { recursive: true, force: true });
}

// TOML expresses the same setting as a header table, a dotted key or an inline
// table. Blindly appending `[features]` beside one of the others produces a
// duplicate key, and Codex then refuses to load the scoped config at all —
// which would break every Codex invocation for that repository.
{
  const override = config => setTomlTableBoolean({ config, table: 'features', key: 'remote_plugin', value: false });
  const occurrences = (text, pattern) => text.match(pattern)?.length || 0;

  for (const [label, input, expected] of [
    ['dotted key', 'features.remote_plugin = true\nmodel = "gpt-5"\n', 'features.remote_plugin = false\nmodel = "gpt-5"\n'],
    ['dotted key with spacing', 'features . remote_plugin = true\n', 'features . remote_plugin = false\n'],
    ['inline table', 'features = { web_search = true, remote_plugin = true }\n', 'features = { web_search = true, remote_plugin = false }\n'],
    ['inline table without the key', 'features = { web_search = true }\n', 'features = { web_search = true, remote_plugin = false }\n'],
    ['empty inline table', 'features = {}\n', 'features = { remote_plugin = false }\n'],
    ['header with a tight comment', '[features]# toggles\nremote_plugin = true\n', '[features]# toggles\nremote_plugin = false\n'],
    ['non-boolean existing value', '[features]\nremote_plugin = 1\n', '[features]\nremote_plugin = false\n'],
    ['quoted key', '[features]\n"remote_plugin" = true\n', '[features]\n"remote_plugin" = false\n'],
    ['trailing comment preserved', '[features]\nremote_plugin = true # operator note\n', '[features]\nremote_plugin = false # operator note\n'],
  ]) {
    const result = override(input);
    assert.equal(result, expected, `${label}: the existing declaration is edited in place`);
    assert.equal(occurrences(result, /remote_plugin/gu), 1, `${label}: no duplicate key is emitted`);
    assert.equal(occurrences(result, /^\s*\[\s*features\s*\]/gmu), occurrences(input, /^\s*\[\s*features\s*\]/gmu), `${label}: no second [features] table is appended`);
    assert.equal(override(result), result, `${label}: the rewrite is idempotent`);
  }

  // A table header written inside a multi-line string is data, not structure.
  assert.equal(override('notice = """\n[features]\nremote_plugin = true\n"""\n'), 'notice = """\n[features]\nremote_plugin = true\n"""\n\n[features]\nremote_plugin = false\n', 'a header inside a string does not capture the override');
  assert.equal(override('[features]\nnotice = """\n[other]\n"""\n'), '[features]\nnotice = """\n[other]\n"""\nremote_plugin = false\n', 'a header inside a string does not end the table early');
  // A dotted key under a different table names a different setting.
  assert.equal(override('[other]\nfeatures.remote_plugin = true\n'), '[other]\nfeatures.remote_plugin = true\n\n[features]\nremote_plugin = false\n', 'only root-scope dotted keys refer to [features]');
}

console.log('✅ issue #2094: curated local plugins cross the authenticated remote-catalog loader boundary');
