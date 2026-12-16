/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { isNativeCodexBuildInput } from '../scripts/detect-code-changes.mjs';

const read = name => fs.readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const job = (workflow, name) => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[\w-]+:\n/u)[0] || '';

test('native build and request inputs invalidate image evidence', { timeout: 10000 }, () => {
  for (const name of [
    'scripts/build-native-codex.py',
    'scripts/verify-native-codex-publish.mjs',
    'scripts/native-codex-packages.mjs',
    'scripts/check-npm-tarball-size.mjs',
    'experiments/issue-3785/native-codex/canonical_auth.rs',
    'experiments/issue-3785/test_native_codex_build.py',
    'experiments/issue-3785/probe-cargo-executable-hardlink.py',
    'experiments/issue-3785/probe-codex-native-platform-flags.py',
    'experiments/issue-3785/probe-codex-native-release-warnings.py',
    'experiments/issue-3785/probe_native_codex_preparation.py',
    'experiments/issue-3785/probe_native_codex_package.py',
    'experiments/issue-3785/probe-packaged-native-codex.mjs',
    'experiments/issue-3785/probe-codex-native-request-auth.mjs',
    'experiments/issue-3785/probe-codex-native-compression.py',
    'experiments/issue-3785/probe-codex-native-limits-generation.py',
    'experiments/issue-3785/probe-codex-native-auth-identity.py',
    'experiments/issue-3785/probe-codex-native-tui-history.py',
    'experiments/issue-3785/probe-codex-native-agent-identity.py',
    'experiments/issue-3785/native_process_group.py',
    'experiments/issue-3785/native_network_fixture.py',
    'experiments/issue-3785/native-request-proxy.mjs',
    'experiments/issue-4159/probe-native-code-mode.mjs',
  ])
    assert.equal(isNativeCodexBuildInput(name), true, name);
  for (const name of ['docs/case-studies/issue-3785/README.md', 'experiments/unrelated.py', 'experiments/issue-3785/PRODUCTION_PLAN.md']) assert.equal(isNativeCodexBuildInput(name), false, name);
});

test('packaged checks and publication assemble the custom fallback only after opt-in', { timeout: 10000 }, async () => {
  const workflow = await read('.github/workflows/release.yml');
  const imageCheck = job(await read('.github/workflows/docker-image-check.yml'), 'verify');
  const assemblyAction = await read('.github/actions/assemble-native-codex/action.yml');
  assert.match(assemblyAction, /pattern: native-codex-runtime-\*/u);
  assert.match(assemblyAction, /python3 scripts\/build-native-codex\.py assemble/u);
  const custom = job(workflow, 'custom-codex-build');
  assert.match(custom, /uses: \.\/\.github\/workflows\/custom-codex-build\.yml/u);
  assert.match(custom, /github.event_name == 'workflow_dispatch' && inputs.build_custom_codex/u);
  assert.doesNotMatch(job(workflow, 'release'), /assemble-native-codex/u);
  for (const [steps, flag, consumer] of [
    [imageCheck, 'inputs.custom_codex', 'bash scripts/docker-pr-build.sh'],
    [job(workflow, 'instant-release'), 'inputs.build_custom_codex', 'node scripts/publish-to-npm.mjs'],
  ]) {
    const assembly = steps.indexOf('uses: ./.github/actions/assemble-native-codex');
    assert.ok(assembly >= 0 && steps.indexOf(consumer) > assembly);
    assert.ok(steps.slice(assembly, assembly + 300).includes(`if: ${flag}`));
  }
});

test('publication checks the actual npm artifact after any pull or version commit', { timeout: 10000 }, async () => {
  const pkg = JSON.parse(await read('package.json'));
  const command = pkg.scripts['changeset:publish'];
  assert.ok(command.indexOf('bash scripts/publish-custom-codex.sh') >= 0);
  assert.ok(command.indexOf('publish-custom-codex.sh') < command.indexOf('changeset publish'));
  const publisher = await read('scripts/publish-custom-codex.sh');
  assert.ok(publisher.indexOf('HIVE_MIND_BUILD_CUSTOM_CODEX') < publisher.indexOf('native-codex-packages.mjs publish'));
  assert.ok(publisher.indexOf('native-codex-packages.mjs publish') < publisher.indexOf('verify-native-codex-publish.mjs'));
  assert.ok(pkg.files.includes('!src/native-codex/runtime'), 'the main tarball must never bundle the executables again');
  const check = await read('scripts/verify-native-codex-publish.mjs');
  assert.ok(check.includes("'pack', '--ignore-scripts', '--json'"));
  assert.ok(check.includes('checkNpmTarballSizes'));
  assert.ok(check.includes("'verify-package'"));
  assert.ok(check.includes('finally'));
});

test('the manual fallback caches recipe-keyed outputs and preserves installed controls', { timeout: 10000 }, async () => {
  const workflow = await read('.github/workflows/custom-codex-build.yml');
  assert.ok(!workflow.includes('  pull_request:'));
  assert.ok(workflow.includes('  workflow_call:'));
  assert.ok(workflow.includes('  workflow_dispatch:'));
  assert.ok(workflow.includes('hashFiles('));
  assert.ok(workflow.includes('--sccache'));
  assert.ok(workflow.includes('probe-packaged-native-codex.mjs'));
  assert.ok(job(workflow, 'installed-runtime').includes('probe-native-code-mode.mjs'));
  assert.ok(workflow.includes('runner: ubuntu-24.04-arm'));
  const flags = workflow.indexOf('probe-codex-native-platform-flags.py');
  const warningCheck = workflow.indexOf('probe-codex-native-release-warnings.py');
  const prepare = workflow.indexOf('python3 scripts/build-native-codex.py prepare');
  const build = workflow.indexOf('python3 scripts/build-native-codex.py build');
  assert.ok(flags > 0 && flags < build, 'both native runners must verify directory admission and link refusal before the large build');
  assert.ok(prepare > 0 && prepare < warningCheck && warningCheck < build, 'both native runners must check the prepared warning sites before the large build');
});
