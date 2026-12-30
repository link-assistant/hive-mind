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
  for (const bad of [
    { ...entry('fixture'), hasInstallScript: true },
    { ...entry('fixture'), resolved: 'file:../repacked' },
    { ...entry('fixture'), integrity: '' },
    { ...entry('fork'), name: 'fork' },
    { ...entry('fixture'), link: true },
  ])
    assert.deepEqual(check('nested/node_modules/fixture', bad), ['node_modules/nested/node_modules/fixture']);
  assert.deepEqual(check('@openai/codex-linux-x64', { ...entry('@openai/codex', '1.0.0-linux-x64'), name: '@openai/codex' }), []);
  assert.ok(check('@openai/codex-linux-x64', { ...entry('substitute', '1.0.0-linux-x64'), name: 'substitute' }).length);
});

test('reject alternate Docker stages, split build commands and CLI repacking', () => {
  assert.equal(prohibited('workflow.yml', 'npm pack @qwen-code/qwen-code@0.27.0 --pack-destination "$fixed"'), false);
  for (const content of ['FROM builder AS build\nRUN cd codex-rs && \\\n cargo build --release', 'RUN npm pack ./node_modules/@anthropic-ai/claude-code', 'RUN git clone https://github.com/sst/opencode.git', 'RUN cp /tmp/replacement /usr/local/bin/agy', 'RUN python edit.py node_modules/@google/gemini-cli/bundle/gemini.js', 'RUN npm install -g @google/gemini-cli@npm:some-fork']) assert.equal(prohibited('Dockerfile', content), true, content);
});
