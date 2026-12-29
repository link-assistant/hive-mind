/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

const workflow = await fs.readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const conditions = Object.fromEntries(
  ['custom-codex-build', 'docker-pr-check', 'docker-coolify-check', 'release', 'instant-release'].map(name => {
    const block = workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][a-z-]*:\n/u)[0];
    const condition = block?.match(/^ {4}if: (.+(?:\n {6}.+)*)/mu)?.[1];
    assert.ok(condition, `missing ${name} condition`);
    return [
      name,
      condition
        .replace(/^\|\n/u, '')
        .replace(/^\$\{\{\s*|\s*\}\}$/gu, '')
        .trim(),
    ];
  })
);

function allowed(job, { event = 'push', ref = 'refs/heads/main', imageChanges = 'false', codeChanges = 'true', workflowChanges = 'false', mode = 'checks', buildDocker = false, buildCustom = false, gate = 'success', nativeGate = 'skipped', preflightGate = 'success', prBuilds = 'true' } = {}) {
  const needs = Object.fromEntries(['changeset-check', 'test-compilation', 'lint', 'check-file-line-limits', 'test-suites', 'test-execution', 'memory-check-linux', 'validate-docs', 'version-check', 'helm-pr-check'].map(name => [name, { result: 'success' }]));
  needs['docker-pr-check'] = { result: gate };
  needs['release-preflight'] = { result: preflightGate };
  needs['detect-changes'] = { result: 'success', outputs: { 'docker-changed': imageChanges, 'workflow-changed': workflowChanges, 'any-code-changed': codeChanges } };
  needs['custom-codex-build'] = { result: nativeGate };
  const inputs = { mode, build_docker: buildDocker, build_custom_codex: buildCustom, release_mode: 'instant' };
  const expression = conditions[job]
    .replaceAll('needs.*.result', 'results')
    .replace(/needs\.([a-z][a-z-]*)/gu, 'needs["$1"]')
    .replace(/\.outputs\.([a-z][a-z-]*)/gu, '.outputs["$1"]');
  return vm.runInNewContext(expression, { vars: prBuilds === null ? {} : { ENABLE_DOCKER_PR_BUILDS: prBuilds }, needs, inputs, results: Object.values(needs).map(item => item.result), github: { ref, event_name: event, event: { inputs } }, contains: (list, item) => list.includes(item), cancelled: () => false }, { timeout: 100 });
}

test('the terminal gate requires the selected image and source checks', () => {
  const required = workflow.split('REQUIRED_SUCCESS_JOBS: >-')[1].split('NEEDS_JSON:')[0];
  const expressions = Array.from(required.matchAll(/\$\{\{ (.+?) \}\}/gu), match => match[1]);
  conditions.required = `[${expressions.join(', ')}].join(" ")`;
  const pr = { event: 'pull_request', ref: 'refs/pull/1/merge', codeChanges: 'false' };
  for (const options of [pr, { ...pr, imageChanges: 'true' }, { ...pr, workflowChanges: 'true' }, { ...pr, imageChanges: 'true', prBuilds: 'false' }, {}, { event: 'workflow_dispatch', buildDocker: true }]) {
    const jobs = allowed('required', options).split(/\s+/u);
    for (const job of ['docker-pr-check', 'docker-coolify-check']) {
      assert.equal(jobs.includes(job), allowed(job, options), `${job} ${JSON.stringify(options)}`);
    }
    for (const job of ['test-compilation', 'test-suites', 'test-execution', 'memory-check-linux']) {
      assert.equal(jobs.includes(job), options.codeChanges !== 'false' || options.workflowChanges === 'true', `${job} ${JSON.stringify(options)}`);
    }
  }
});

test('packaged image checks run for every main push eligible for a release', () => {
  assert.equal(allowed('docker-pr-check'), true, 'test-only releases still require packaged checks');
  for (const changes of [{ imageChanges: 'true' }, { workflowChanges: 'true' }]) {
    const options = { ...changes, codeChanges: 'false' };
    assert.equal(allowed('release', options), true, JSON.stringify(changes));
    assert.equal(allowed('docker-pr-check', options), true, JSON.stringify(changes));
  }
});

test('manual main release cannot skip image checks when change detection is empty', () => {
  assert.equal(allowed('docker-pr-check', { event: 'workflow_dispatch', mode: 'release', codeChanges: 'false' }), true);
});

test('manual branch checks can request all image layouts', () => {
  const options = { event: 'workflow_dispatch', ref: 'refs/heads/feature', codeChanges: 'false', prBuilds: 'false' };
  for (const job of ['docker-pr-check', 'docker-coolify-check']) {
    assert.equal(allowed(job, options), false);
    assert.equal(allowed(job, { ...options, buildDocker: true }), true);
    assert.equal(allowed(job, { ...options, buildDocker: true, buildCustom: true, nativeGate: 'failure' }), false);
  }
});

test('custom Codex builds only on explicit dispatch after credential preflight', () => {
  for (const event of ['push', 'pull_request', 'workflow_dispatch']) {
    assert.equal(allowed('custom-codex-build', { event, imageChanges: 'true' }), false);
  }
  const optedIn = { event: 'workflow_dispatch', ref: 'refs/heads/feature', buildCustom: true };
  assert.equal(allowed('custom-codex-build', optedIn), true);
  assert.equal(allowed('custom-codex-build', { ...optedIn, preflightGate: 'failure' }), false);
});

test('PR image selection and docs-only main pushes retain their existing behavior', () => {
  assert.equal(allowed('docker-pr-check', { event: 'pull_request', ref: 'refs/pull/1/merge', imageChanges: 'true' }), true);
  assert.equal(allowed('docker-pr-check', { event: 'pull_request', ref: 'refs/pull/1/merge' }), false);
  assert.equal(allowed('docker-pr-check', { codeChanges: 'false' }), false);
});

// #4017 made real PR Docker builds opt-in; release and instant-release still
// require this job, so the opt-in must never gate main publication candidates.
test('PR builds stay opt-in while main publication checks never depend on the opt-in', () => {
  for (const prBuilds of [null, '', 'false']) {
    assert.equal(allowed('docker-pr-check', { event: 'pull_request', ref: 'refs/pull/1/merge', imageChanges: 'true', prBuilds }), false, `PR with ${prBuilds}`);
    assert.equal(allowed('docker-pr-check', { prBuilds }), true, `main push with ${prBuilds}`);
    assert.equal(allowed('docker-pr-check', { event: 'workflow_dispatch', mode: 'release', codeChanges: 'false', prBuilds }), true, `manual release with ${prBuilds}`);
  }
});

for (const job of ['release', 'instant-release']) {
  test(`${job} refuses skipped, cancelled and failed packaged checks`, () => {
    const event = job === 'release' ? 'push' : 'workflow_dispatch';
    assert.equal(allowed(job, { event, mode: 'release' }), true);
    for (const gate of ['skipped', 'cancelled', 'failure']) assert.equal(allowed(job, { event, mode: 'release', gate }), false, gate);
  });
}

for (const job of ['docker-pr-check', 'release', 'instant-release']) {
  test(`${job} refuses an unverified native package`, () => {
    const event = job === 'release' ? 'push' : 'workflow_dispatch';
    for (const nativeGate of ['skipped', 'cancelled', 'failure']) assert.equal(allowed(job, { event, mode: 'release', buildCustom: true, nativeGate }), false, nativeGate);
  });
}

test('Docker probes receive the native recipe version for each selected image', { timeout: 10000 }, async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'hive-native-image-probe-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const version = '12.34.56';
  const baseImage = 'ARG HIVE_MIND_BOX_IMAGE=fixture\n';
  const dockerStub = String.raw`#!/bin/sh
for arg do
  case "$arg" in
    CODEX_PROBE_VERSION=*|konard/*:test) printf '%s\n' "$arg";;
  esac
done
`;
  await Promise.all([fs.mkdir(path.join(directory, 'scripts')), fs.mkdir(path.join(directory, 'src/native-codex'), { recursive: true })]);
  const fixture = {
    Dockerfile: baseImage,
    'Dockerfile.dind': baseImage,
    'src/native-codex/recipe.json': JSON.stringify({ version }),
    'scripts/verify-controller-handover.sh': 'echo "HANDOVER $1"\n',
    'scripts/verify-dind-exec-defaults.sh': 'echo "DINd $1"\n',
    'scripts/docker-pr-verify-mount-backing.mjs': 'console.log(`MOUNT ${process.argv[2]}`);\n',
  };
  await Promise.all(Object.entries(fixture).map(([name, content]) => fs.writeFile(path.join(directory, name), content)));
  await fs.writeFile(path.join(directory, 'docker'), dockerStub, { mode: 0o700 });
  const script = fileURLToPath(new URL('../scripts/docker-pr-verify-containers.sh', import.meta.url));
  const main = 'konard/hive-mind:test';
  const dind = 'konard/hive-mind-dind:test';
  for (const [variant, images] of [
    ['standard', [main]],
    ['dind', [dind]],
    [undefined, [main, dind]],
  ]) {
    const { stdout } = await promisify(execFile)('bash', [script, ...(variant ? [variant] : [])], { cwd: directory, env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, IMAGE_NAME: 'konard/hive-mind', DIND_IMAGE_NAME: 'konard/hive-mind-dind', HIVE_MIND_BUILD_CUSTOM_CODEX: 'true' }, timeout: 5000 });
    const lines = stdout.split('\n');
    assert.deepEqual(
      lines.filter(line => line.startsWith('konard/')),
      [...images, ...images],
      'run the smoke and native CLI probes only for selected images'
    );
    assert.deepEqual(
      lines.filter(line => line.startsWith('CODEX_PROBE_VERSION=')),
      images.map(() => `CODEX_PROBE_VERSION=${version}`)
    );
    assert.deepEqual(
      lines.filter(line => line.startsWith('HANDOVER ')),
      images.map(tag => 'HANDOVER ' + tag)
    );
    assert.equal(lines.includes(`DINd ${dind}`), images.includes(dind));
    assert.ok(lines.includes(`MOUNT ${variant ?? 'all'}`));
  }
});
