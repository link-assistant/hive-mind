/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AGENTIC_CLI_TARGETS, isAgenticCliAutoUpdateEnabled, listAgenticCliUpdateTargets, rememberInstalledCodexStock, updateAgenticClisWhenIdle } from '../src/lib/agents/cli/agentic-cli-updater.mjs';
import { agentCliPrunesOrphanSnapshots } from '../src/lib/agents/version-gates.mjs';
import { getInstalledCodexStockManifest } from '../src/lib/agents/codex/installed-stock.mjs';
import { readCodexStockManifest } from '../src/lib/agents/codex/runtime-probe.mjs';
import { publishBunCliUpdate, updateNativeClaude } from '../src/lib/agents/cli/agentic-cli-install.mjs';
import { promises as io } from 'node:fs';
import { buildStartCommandArgs } from '../src/lib/docker/isolation/index.mjs';
import { runAgentConfigAudit } from '../src/lib/agents/config/audit.mjs';
import { CodexStockBaselineError } from '../src/lib/agents/codex/stock/skills.mjs';

const execFileAsync = promisify(execFile);
const agenticIds = ['claude', 'codex', 'agent', 'opencode', 'gemini', 'qwen', 'copilot'];
const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

for (const dockerfile of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
  test(`${dockerfile} allows the bundled CLIs to update by default`, async () => {
    const content = await read(dockerfile);
    const excluded = content.match(/^ENV HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE=([^\n]*)/mu)?.[1];
    const env = excluded === undefined ? {} : { HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE: excluded };
    assert.equal(isAgenticCliAutoUpdateEnabled(env), true);
    assert.deepEqual(
      listAgenticCliUpdateTargets(env, { only: agenticIds })
        .map(({ id }) => id)
        .sort(),
      [...agenticIds].sort()
    );
    assert.deepEqual(listAgenticCliUpdateTargets(env), AGENTIC_CLI_TARGETS);
  });

  test(`${dockerfile} resolves stable upstream CLI releases at build time`, async () => {
    const content = await read(dockerfile);
    assert.match(content, /bash \/tmp\/claude-code-install\.sh "\$\{CLAUDE_CODE_VERSION\}"/u);
    for (const { package: packageName } of AGENTIC_CLI_TARGETS.filter(({ id }) => agenticIds.includes(id) && id !== 'claude')) {
      assert.match(content, new RegExp(`${packageName.replaceAll('.', '\\.')}@\\$\\{[A-Z_]+_VERSION\\}`, 'u'), `Missing a checked release of ${packageName}`);
    }
    assert.match(content, /ARG HIVE_MIND_AGENTIC_CLI_REFRESH/u);
  });
}

test('Docker task launch passes explicit CLI update settings, including an empty exclusion', async () => {
  const options = { backend: 'docker', tool: 'copilot', existsSync: () => false };
  const prefix = 'HIVE_MIND_AGENTIC_CLI_';
  const updateArgs = args => args.filter((arg, index) => args[index - 1] === '-e' && arg.startsWith(prefix));
  assert.deepEqual(updateArgs(await buildStartCommandArgs('solve', [], { ...options, env: {} })), []);
  assert.deepEqual(
    updateArgs(
      await buildStartCommandArgs('solve', [], {
        ...options,
        env: {
          HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE: '0',
          HIVE_MIND_AGENTIC_CLI_UPDATE_ONLY: 'agent,codex',
          HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE: '',
          HIVE_MIND_AGENTIC_CLI_UNRELATED: 'not-forwarded',
        },
      })
    ).sort(),
    [`${prefix}AUTO_UPDATE=0`, `${prefix}UPDATE_EXCLUDE=`, `${prefix}UPDATE_ONLY=agent,codex`]
  );
  assert.deepEqual(
    listAgenticCliUpdateTargets({ HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE: 'codex,gemini' }, { only: agenticIds }).map(({ id }) => id),
    ['claude', 'agent', 'qwen', 'copilot', 'opencode']
  );
});

for (const dockerfile of ['Dockerfile', 'Dockerfile.dind']) {
  test(`${dockerfile} keeps native dispatchers on PATH after Box sources its shell profile`, async t => {
    const home = await mkdtemp(path.join(tmpdir(), 'hive-4168-profile-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const bashrc = path.join(home, '.bashrc');
    await writeFile(bashrc, 'export PATH="$HOME/.bun/bin:$PATH"\n');
    const content = await read(dockerfile);
    const install = content.match(/^RUN (echo 'export PATH="\$HOME\/\.local\/bin:\$PATH"' >> "\$HOME\/\.bashrc")$/mu);
    assert.ok(install, 'Missing dispatcher PATH precedence in the shell profile');
    const { stdout } = await execFileAsync('bash', ['-c', `${install[1]} && source "$HOME/.bashrc" && printf '%s' "$PATH"`], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
    assert.deepEqual(stdout.split(path.delimiter).slice(0, 2), [path.join(home, '.local/bin'), path.join(home, '.bun/bin')]);
    assert.match(content, /^RUN --network=none HIVE_MIND_AGENT_RUNTIME_DEBUG=1 \/usr\/local\/bin\/entrypoint\.sh node .*verify-agent-runtime\.mjs/mu);
  });
}

test('the new Codex catalog and its recorded predecessor are audited by content', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'hive-4168-stock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bun', 'bin');
  const home = path.join(root, 'home');
  const stock = path.join(home, '.codex', 'skills', '.system');
  const command = path.join(bin, 'codex');
  const packageDir = path.join(root, 'node_modules', '@openai', 'codex');
  const launcher = path.join(packageDir, 'bin', 'codex.js');
  await mkdir(bin, { recursive: true });
  await mkdir(path.dirname(launcher), { recursive: true });
  await mkdir(path.join(stock, 'new-skill'), { recursive: true });
  await writeFile(path.join(home, '.codex/config.toml'), '[features]\nremote_plugin = false\nplugins = false\napps = false\n');
  await writeFile(
    launcher,
    `#!${process.execPath}
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
const { version, content } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (process.argv.includes('--version')) {
  if(content==='switch') await writeFile(new URL('../package.json',import.meta.url),JSON.stringify({version, content:'replaced',type:'module'}));
  console.log('codex-cli ' + version);
} else {
  const directory = path.join(process.env.CODEX_HOME, 'skills', '.system', 'new-skill');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'SKILL.md');
  await writeFile(file, content);
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    const result = method === 'skills/list' ? { data: [{ cwd: process.cwd(), errors: [], skills: [{ path: file, name: 'new-skill', scope: 'system', enabled: true }] }] } : {};
    if (id && content === 'duplicate') console.log(JSON.stringify({ id, result }));
    if (id) console.log(JSON.stringify(content === 'conflict' ? { id, result, error: null } : { id, result }));
  }
}
`,
    { mode: 0o700 }
  );
  await symlink(launcher, command);
  const install = (version, content, directory = packageDir) => writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@openai/codex', version, content, type: 'module', bin: { codex: 'bin/codex.js' } }));
  const env = { HIVE_MIND_IMAGE_NATIVE_BIN: path.join(root, 'native'), BUN_INSTALL: path.dirname(bin), HIVE_MIND_STATE_DIR: path.join(root, 'state') };
  const check = () => runAgentConfigAudit({ tool: 'codex', homeDir: home, env, systemRoots: { codex: path.join(root, 'managed') }, autoRepair: false, requireClean: true });
  const skill = path.join(stock, 'new-skill', 'SKILL.md');
  for (const invalid of ['duplicate', 'conflict']) {
    await install('0.171.0', invalid);
    await assert.rejects(readCodexStockManifest({ entrypoint: launcher, version: '0.171.0' }), /invalid response/);
  }
  await install('0.171.0', 'switch');
  await assert.rejects(getInstalledCodexStockManifest(env), /changed during discovery/);
  await install('0.171.0', 'previous upstream content');
  await writeFile(skill, 'previous upstream content');
  await check();

  const refresh = (latest, stagedVersion) =>
    updateAgenticClisWhenIdle({
      env,
      force: true,
      only: ['codex'],
      getActiveTasksImpl: async () => [],
      run: async (binary, args, options) => {
        if (binary === 'npm') return { stdout: latest };
        if (binary === 'bun') {
          const stagedPackage = path.join(options.env.BUN_INSTALL_GLOBAL_DIR, 'node_modules/@openai/codex');
          const stagedLauncher = path.join(stagedPackage, 'bin/codex.js');
          await mkdir(path.dirname(stagedLauncher), { recursive: true });
          await mkdir(options.env.BUN_INSTALL_BIN);
          await writeFile(stagedLauncher, await readFile(launcher), { mode: 0o700 });
          await symlink(stagedLauncher, path.join(options.env.BUN_INSTALL_BIN, 'codex'));
          await install(stagedVersion, 'current upstream content', stagedPackage);
          return {};
        }
        assert.equal(binary, command);
        return execFileAsync(command, args);
      },
    });
  const update = await refresh('0.172.0', '0.172.0');
  assert.deepEqual(update.updated, [{ id: 'codex', from: '0.171.0', to: '0.172.0' }]);
  await check(); // A stock tree written before the binary update remains valid.
  await writeFile(skill, 'current upstream content');
  await check();
  const active = await readlink(command);
  const failed = await refresh('0.173.0', '0.171.0');
  assert.equal(failed.failed.length, 1);
  assert.equal(await readlink(command), active, 'a failed candidate never becomes the active executable');
  // A replacement image brings its own CLI and retains the bot's state.
  await rememberInstalledCodexStock({ env });
  await install('0.173.0', 'replacement image content');
  await unlink(command);
  await symlink(launcher, command);
  await check();
  await writeFile(skill, 'replacement image content');
  await check();
  await writeFile(skill, 'modified content');
  await assert.rejects(check(), CodexStockBaselineError);
});

test('a Claude update is isolated until the staged executable passes its version check', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'hive-claude-staged-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const versions = path.join(home, '.local/share/claude/versions');
  const previous = path.join(versions, '1.0.0');
  const command = path.join(home, '.local/bin/claude');
  await mkdir(versions, { recursive: true });
  await mkdir(path.dirname(command), { recursive: true });
  await writeFile(previous, '#!/bin/sh\necho "1.0.0 (Claude Code)"\n', { mode: 0o700 });
  await symlink(previous, command);

  const refresh = reportedVersion =>
    updateNativeClaude({
      command,
      version: '2.0.0',
      env: { ...process.env, HOME: home },
      io,
      run: async (installer, args, { env }) => {
        assert.equal(installer, previous);
        assert.deepEqual(args, ['install', '2.0.0']);
        assert.notEqual(env.HOME, home);
        assert.equal(env.ANTHROPIC_API_KEY, undefined);
        const staged = path.join(env.HOME, '.local/share/claude/versions/2.0.0');
        await mkdir(path.dirname(staged), { recursive: true });
        await writeFile(staged, `#!/bin/sh\necho "${reportedVersion} (Claude Code)"\n`, { mode: 0o700 });
        assert.equal(await readlink(command), previous);
      },
    });

  await assert.rejects(refresh('1.0.0'), /did not report the expected version/);
  assert.equal(await readlink(command), previous);
  await assert.rejects(refresh('error expected 2.0.0, current 1.0.0'), /did not report the expected version/);
  await refresh('2.0.0');
  assert.equal(await readlink(command), path.join(versions, '2.0.0'));
  assert.match((await execFileAsync(previous, ['--version'])).stdout, /1\.0\.0/);
});

test('Antigravity validates its manifest and uses its own updater during a mixed refresh', async t => {
  if (!['x64', 'arm64'].includes(process.arch) || !['darwin', 'linux', 'win32', 'android'].includes(process.platform)) return t.skip('No Antigravity manifest for this platform');
  const root = await mkdtemp(path.join(tmpdir(), 'hive-agy-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let published = 'stable release 1.6.1';
  let antigravity = '1.5.25';
  let claude = '2.0.0';
  const nativeUpdates = [];
  const managedUpdates = [];
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /^https:\/\/antigravity-cli-auto-updater-[\w.-]+\/manifests\/[\w.-]+\.json$/u);
    return globalThis.Response.json({ version: published });
  });

  const refresh = () =>
    updateAgenticClisWhenIdle({
      env: { HIVE_MIND_STATE_DIR: root },
      force: true,
      only: ['claude', 'antigravity'],
      getActiveTasksImpl: async () => [],
      run: async (binary, args) => {
        if (binary === 'npm') {
          assert.deepEqual(args, ['view', '@anthropic-ai/claude-code', 'version']);
          return { stdout: '2.1.0' };
        }
        if (binary === 'claude') return { stdout: `${claude} (Claude Code)` };
        assert.equal(binary, 'agy');
        if (args[0] === '--version') return { stdout: `agy ${antigravity}` };
        nativeUpdates.push(args);
        antigravity = '1.6.1';
        return {};
      },
      updateManagedImpl: async (target, version) => {
        managedUpdates.push([target.id, version]);
        claude = version;
      },
    });

  const first = await refresh();
  assert.deepEqual(first.updated, [{ id: 'claude', from: '2.0.0', to: '2.1.0' }]);
  assert.deepEqual(
    first.failed.map(({ id }) => id),
    ['antigravity']
  );
  assert.deepEqual(nativeUpdates, []);

  published = '1.6.1';
  const second = await refresh();
  assert.deepEqual(second.updated, [{ id: 'antigravity', from: '1.5.25', to: '1.6.1' }]);
  assert.deepEqual(second.failed, []);
  assert.deepEqual(nativeUpdates, [['update']]);
  assert.deepEqual(managedUpdates, [['claude', '2.1.0']]);
});

test('Agent version floors reject ambiguous output and preserve prereleases', () => {
  assert.equal(agentCliPrunesOrphanSnapshots('@link-assistant/agent 0.26.1-rc.1'), false);
  assert.equal(agentCliPrunesOrphanSnapshots('expected 0.26.1, actual 0.25.1'), false);
  assert.equal(agentCliPrunesOrphanSnapshots('@link-assistant/agent 0.26.1'), true);
});

test('losing the rename reply cannot leave an active Bun command pointing to a deleted release', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'hive-cli-link-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const command = path.join(home, 'bin/qwen');
  await mkdir(path.dirname(command));
  await symlink('old', command);
  let inherited;
  const options = {
    command,
    target: { id: 'qwen', binary: 'qwen', package: '@qwen-code/qwen-code' },
    env: { PATH: process.env.PATH, OPENAI_API_KEY: 'synthetic' },
    version: '2.0.0',
    run: async (_, args, { env }) => {
      inherited = env.OPENAI_API_KEY;
      await mkdir(env.BUN_INSTALL_BIN);
      await writeFile(path.join(env.BUN_INSTALL_BIN, 'qwen'), '#!/bin/sh\necho 2.0.0\n', { mode: 0o700 });
    },
    io: {
      ...io,
      rename: async (...args) => {
        await io.rename(...args);
        throw new Error('lost reply');
      },
    },
  };
  await assert.rejects(publishBunCliUpdate(options), /lost reply/);
  assert.equal((await execFileAsync(command, ['--version'])).stdout.trim(), '2.0.0');
  assert.equal(inherited, undefined);
  const installed = await readlink(command);
  await assert.rejects(publishBunCliUpdate({ ...options, io: { ...io, rename: async () => {} } }), /not confirmed/);
  assert.equal(await readlink(command), installed);
});
