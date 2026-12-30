/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prohibited } from '../scripts/check-upstream-agents.mjs';
test('all executable sources are subject to the same distribution policy', () => {
  for (const [file, code] of [
    ['experiments/issue-4055/update-native-digests.py', ''],
    ['experiments/issue-4050/installed-admission-replay.mjs', ''],
    ['experiments/issue-4050/fake-registry-variant-install.mjs', ''],
    ['ci/helper.sh', 'cargo build --manifest-path codex-rs/Cargo.toml'],
    ['.github/workflows/manual.yml', 'run: git clone https://github.com/openai/codex.git'],
    ['coolify/Dockerfile', 'RUN sed -i s/a/b/ node_modules/@google/gemini-cli/bundle/gemini.js'],
    ['tools/fixture.py', 'write_text("node_modules/@qwen-code/qwen-code/chunks")'],
    ['package.json', '{"postinstall":"patch-package"}'],
  ])
    assert.equal(prohibited(file, code), true, file);
  assert.equal(prohibited('scripts/install.sh', 'npm install @openai/codex@0.180.0'), false);
  assert.equal(prohibited('Dockerfile', 'RUN cargo build --manifest-path clients/Cargo.toml'), false);
});

test('an absence check in the commander tests does not exempt other lines', () => {
  const check = "  assert.strictEqual(packageJson.dependencies?.['patch-package'], undefined);";
  assert.equal(prohibited('test.mjs', check), false);
  assert.equal(prohibited('test.mjs', check + '\nexec("patch-package")'), true);
});

test('install scripts, replacements and native aliases need reviewed lock identities', async () => {
  const { inspectLock } = await import('../scripts/check-upstream-agents.mjs');
  const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const entry = (name, version = '1.0.0') => ({ version, integrity, resolved: 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz' });
  const check = (key, record) => inspectLock({ packages: { '': {}, ['node_modules/' + key]: record } });
  assert.deepEqual(check('nested/node_modules/fixture', entry('fixture')), []);
  assert.deepEqual(check('conversation-lino-codec', entry('conversation-lino-codec')), ['node_modules/conversation-lino-codec']);
  for (const bad of [
    { ...entry('fixture'), hasInstallScript: true },
    { ...entry('fixture'), resolved: 'file:../repacked' },
    { ...entry('fixture'), integrity: '' },
    { ...entry('fork'), name: 'fork' },
    { ...entry('fixture'), link: true },
  ])
    assert.deepEqual(check('nested/node_modules/fixture', bad), ['node_modules/nested/node_modules/fixture']);
  assert.deepEqual(check('@openai/codex-linux-x64', { ...entry('@openai/codex', '1.0.0-linux-x64'), name: '@openai/codex' }), ['node_modules/@openai/codex-linux-x64']);
  assert.ok(check('@openai/codex-linux-x64', { ...entry('substitute', '1.0.0-linux-x64'), name: 'substitute' }).length);
});

test('reject alternate Docker stages, split build commands and CLI repacking', () => {
  assert.equal(prohibited('workflow.yml', 'npm pack @qwen-code/qwen-code@0.27.0 --pack-destination "$fixed"'), false);
  for (const content of ['FROM builder AS build\nRUN cd codex-rs && \\\n cargo build --release', 'RUN npm pack ./node_modules/@anthropic-ai/claude-code', 'RUN git clone https://github.com/sst/opencode.git', 'RUN cp /tmp/replacement /usr/local/bin/agy', 'RUN python edit.py node_modules/@google/gemini-cli/bundle/gemini.js', 'RUN npm install -g @google/gemini-cli@npm:some-fork']) assert.equal(prohibited('Dockerfile', content), true, content);
});

test('reject writes through installation path variables, archive overlays and Docker copy stages', () => {
  for (const [file, source] of [
    ['Dockerfile', 'FROM stock\nCOPY --from=tools /out/client /usr/local/bin/codex'],
    ['Dockerfile', 'COPY ["replacement", "/usr/local/bin/agy"]'],
    ['Dockerfile', 'COPY --chmod=0755 scripts/image-agentic-cli.sh /home/box/.bun/bin/codex'],
    ['Dockerfile', 'ADD agent.tgz /opt/node_modules/@google/gemini-cli/'],
    ['build.py', 'Path("node_modules/@openai/codex/bin/codex.js").write_bytes(data)'],
    ['build.py', 'bundle = Path("node_modules/@qwen-code/qwen-code/bundle.js")\nbundle.write_text(contents)'],
    ['install.sh', 'dest=/opt/node_modules/@google/gemini-cli/bundle/gemini.js\nsed -i s/a/b/ "$dest"'],
    ['install.sh', 'printf %s "$content" > /opt/bin/claude'],
    ['tools.mjs', "const destination = resolve('node_modules/opencode-ai/bin/opencode');\nawait fs.writeFile(destination, replacement)"],
  ])
    assert.equal(prohibited(file, source), true, file + ' ' + source);
  for (const source of ['COPY --from=tools /usr/local/bin/codex /checks/stock', 'file=/opt/node_modules/@google/gemini-cli/bundle/gemini.js\nsha512sum "$file" > /tmp/report', 'const stock = resolve("node_modules/opencode-ai/bin/opencode");\nawait fs.writeFile(report, stock)', 'COPY --chmod=0755 scripts/image-agentic-cli.sh /home/box/.local/bin/codex', 'COPY config /home/user/.codex/config.toml']) assert.equal(prohibited('Dockerfile', source), false, source);
});

test('agent substitutions through package manifests and indirect file copies are refused', () => {
  for (const key of ['dependencies', 'optionalDependencies', 'overrides', 'resolutions', 'devDependencies']) {
    for (const selector of ['npm:alternate@1', 'file:../agent', 'github:owner/agent', 'https://example.invalid/tool.tgz', 'owner/repo']) {
      assert.equal(prohibited('tools/package.json', JSON.stringify({ [key]: { '@openai/codex': selector } })), true, key + ' ' + selector);
    }
  }
  for (const source of ['dest=/opt/node_modules/@openai/codex-linux-x64/vendor/tool\ncp replacement "$dest"', 'target=/opt/bin/agy\nnext="$target"\ninstall -m755 replacement "$next"', 'const file = "/opt/node_modules/@anthropic-ai/claude-code/cli.js";\nawait fs.copyFile(source, file)', 'from pathlib import Path\nshutil.copyfile(source, "node_modules/opencode-ai/cli.js")', 'ln -sf alt "/opt/bin/gemini"', 'cp client /opt/bin/codex 2>/dev/null', 'mv altered /opt/bin/claude # comment']) assert.equal(prohibited('tools/install.sh', source), true, source);
  for (const source of ['cp /opt/bin/agy ./check', 'cp /opt/bin/claude ./check', 'const file = "/opt/bin/gemini";\nawait fs.copyFile(file, report)']) assert.equal(prohibited('tools/report.sh', source), false, source);
  assert.equal(prohibited('package.json', JSON.stringify({ dependencies: { '@openai/codex': '^0.180.0' } })), false);
});

test('changes to native probes invalidate the image checks and retired builders have no lint exclusions', async () => {
  const { readFile } = await import('node:fs/promises');
  const { isAgentProbe } = await import('../scripts/detect-code-changes.mjs');
  assert.equal(isAgentProbe('scripts/check-npm-tarball-size.mjs'), true);
  assert.equal(isAgentProbe('experiments/issue-3785/probe-codex-native-resume.mjs'), true);
  assert.equal(isAgentProbe('docs/upstream-agents.md'), false);
  const rules = await readFile('.github/zizmor.yml', 'utf8');
  assert.doesNotMatch(rules, /custom-codex-build/);
  assert.match(await readFile('.github/workflows/workflows.yml', 'utf8'), /uses: zizmorcore\/zizmor-action@/);
});
test('oversized release guidance keeps agent distributions external', async () => {
  const { buildPayloadTooLargeGuidance, isPayloadTooLarge } = await import('../scripts/publish-failure-classifier.mjs');
  assert.equal(isPayloadTooLarge('npm error E413'), true);
  assert.match(buildPayloadTooLargeGuidance('hive-mind'), /keep external agent tools outside/i);
});

test('a separate checkout enforces locks and inspects scripts run through interpreters', async t => {
  const { inspect } = await import('../scripts/check-upstream-agents.mjs');
  const { mkdtemp, rm, symlink, writeFile } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'agent-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const invalid = JSON.stringify({ packages: { '': {}, 'node_modules/tool': { link: true } } });
  for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) await writeFile(join(root, name), invalid);
  const scripts = ['step', 'install.sh.in', 'run.cmd', 'update.psm1', 'build.fish'];
  for (const name of [...scripts, 'payload.txt']) await writeFile(join(root, name), 'cp replacement /opt/bin/codex\n', { mode: 0o644 });
  await writeFile(join(root, 'stock.py'), 'print("control")');
  const expected = [...scripts, 'package-lock.json node_modules/tool', 'npm-shrinkwrap.json node_modules/tool'];
  if (process.platform !== 'win32') {
    await symlink('stock.py', join(root, 'safe.py'));
    await symlink('payload.txt', join(root, 'setup.sh'));
    await symlink('../outside', join(root, 'escape.sh'));
    expected.push('setup.sh', 'escape.sh');
  }
  git('add', '--all');
  assert.deepEqual(await inspect(root), expected.sort());
});

test('require a reviewed version and archive for each locked agent', async () => {
  const { inspectLock } = await import('../scripts/check-upstream-agents.mjs');
  const { readFile } = await import('node:fs/promises');
  for (const [dir, name] of [
    ['.', 'agent-commander'],
    ['.', 'conversation-lino-codec'],
    ['experiments/issue-4461/stock-cli', '@openai/codex-linux-x64'],
    ['experiments/issue-3785/native-codex/stock-cli', '@openai/codex-linux-x64'],
    ['experiments/issue-3785/native-qwen/stock-cli', '@qwen-code/qwen-code'],
    ['experiments/issue-3785/native-gemini/stock-cli', '@google/gemini-cli'],
  ]) {
    const lock = JSON.parse(await readFile(dir + '/package-lock.json', 'utf8'));
    const key = 'node_modules/' + name;
    assert.deepEqual(inspectLock(lock), []);
    const item = lock.packages[key];
    item.integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
    assert.deepEqual(inspectLock(lock), [key]);
    item.resolved = item.resolved.replace(item.version, '987.654.321');
    item.version = '987.654.321';
    assert.deepEqual(inspectLock(lock), [key]);
  }
});

test('runtime-discovered agent paths cannot be rewritten or replaced', () => {
  const lookup = 'const receipt = await $`which claude`;\nconst cli = receipt.stdout.toString().trim();\n';
  assert.equal(prohibited('tool.mjs', lookup + 'await fs.readFile(cli);'), false);
  assert.equal(prohibited('tool.mjs', lookup + 'await fs.writeFile(cli, content);'), true);
  assert.equal(prohibited('tool.sh', 'bin=$(command -v codex)\ncp backup "$bin"'), true);
  assert.equal(prohibited('tool.sh', 'sed -i s/a/b/ "$(which agy)"'), true);
});

test('Claude status reads a bounded header and legacy runtime flags leave installation and backup untouched', async t => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, delimiter } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const home = await mkdtemp(join(tmpdir(), 'claude runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'claude');
  const original = '#!/usr/bin/env node\nthrow Error("must not execute");';
  await writeFile(bin, original, { mode: 0o700 });
  await writeFile(bin + '.nodejs-backup', 'existing');
  const run = arg => spawnSync(process.execPath, ['claude-runtime.mjs', arg], { encoding: 'utf8', env: { HOME: home, PATH: home + delimiter + process.env.PATH } });
  for (const option of ['--to-bun', '--to-node']) {
    const result = run(option);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unmodified upstream/);
    assert.equal(await readFile(bin, 'utf8'), original);
    assert.equal(await readFile(bin + '.nodejs-backup', 'utf8'), 'existing');
  }
  assert.match(run('--status').stdout, /Node.js/);
  await writeFile(bin, '\x7fELFbinary-canary');
  const status = run('--status');
  assert.equal(status.status, 0);
  assert.match(status.stdout, /native/i);
  assert.doesNotMatch(status.stdout, /canary/);
});
