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
