#!/usr/bin/env node

/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-docker-pr-memory-'));
try {
  const bin = path.join(fixture, 'bin');
  fs.mkdirSync(bin);
  const mock = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const name = path.basename(process.argv[1]);
let args = process.argv.slice(2);
const root = process.env.HIVE_DOCKER_MEMORY_FIXTURE;
const log = entry => fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(entry) + '\\n');
const refuse = message => { console.error(message); process.exit(1); };
log({name, args});
if (name === 'sudo') {
  if (args[0] === '-n') args.shift();
  if (args[0] === 'true') process.exit(0);
  if (args[0] === 'install' && args[1] === '-d' && args[2] === '/run/systemd/system/docker.service.d') process.exit(0);
  if (args[0] === 'tee' && args[1] === '/run/systemd/system/docker.service.d/hive-pr-memory.conf') {
    fs.writeFileSync(path.join(root, 'drop-in'), fs.readFileSync(0));
    process.exit(0);
  }
  if (args[0] === 'systemctl' && args[1] === 'daemon-reload') process.exit(0);
  if (args[0] === 'systemctl' && args[1] === 'restart' && args[2] === 'docker') {
    if (!fs.existsSync(path.join(root, 'drop-in'))) refuse('Docker restarted without memory configuration');
    const config = fs.readFileSync(path.join(root, 'drop-in'), 'utf8');
    if (!config.includes('GOMEMLIMIT=6GiB') || !config.includes('GOGC=50')) refuse('Missing exporter memory settings');
    fs.writeFileSync(path.join(root, 'running-config'), config);
    process.exit(0);
  }
  refuse('Unexpected privileged command: ' + args.join(' '));
}
if (name === 'df' && args[0] === '-Pk' || args[0] === 'run' && args.includes('df')) {
  const scope = name === 'df' ? 'host' : args.join(' ').includes('/var/lib/containerd') ? 'containerd' : 'docker';
  console.log('Filesystem 1024-blocks Used Available Capacity Mounted');
  console.log('store 99999999 1 ' + (scope === process.env.LOW_SPACE ? '256' : '99999998') + ' 1% /');
  process.exit(0);
}
if (args[0] === 'info') { console.log('/var/lib/docker overlayfs'); process.exit(0); }
if (args[0] === 'context') { console.log('ssh://fixture'); process.exit(0); }
if (args[0] === 'images') { console.log('REPOSITORY TAG'); process.exit(0); }
if (args[0] === 'build') {
  if (process.env.GITHUB_ACTIONS === 'true' && !fs.existsSync(path.join(root, 'running-config'))) {
    refuse('CI exporter starts before the daemon memory policy is active');
  }
  console.log('Mock image build completed');
  if (process.env.HIVE_DOCKER_BUILD_LOG_ERROR === 'true') console.log('installer.sh: 17: VERSION: unbound variable');
  process.exit(0);
}
if (args[0] === 'run') {
  const image = args.indexOf('hive-mind-coolify:test');
  if (image === -1) refuse('Expected the Coolify image');
  const result = spawnSync('bash', args.slice(image + 1), { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
refuse('Unexpected Docker command: ' + args.join(' '));
`;
  for (const name of ['sudo', 'docker', 'df']) fs.writeFileSync(path.join(bin, name), mock, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'tesseract'), '#!/bin/sh\n[ "$1" = --list-langs ] && printf "%s\\n" "$HIVE_COOLIFY_OCR_LANGUAGES"\n', { mode: 0o700 });

  const runBuild = (name, onActions, args = [], overrides = {}) => {
    const run = path.join(fixture, name);
    fs.mkdirSync(run);
    fs.copyFileSync('Dockerfile', path.join(run, 'Dockerfile'));
    fs.copyFileSync('Dockerfile.dind', path.join(run, 'Dockerfile.dind'));
    const result = spawnSync('bash', [path.resolve('scripts/docker-pr-build.sh'), ...args], {
      cwd: run,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_ACTIONS: String(onActions),
        DOCKER_PR_EXTRA_SWAP_GB: '0',
        DOCKER_PR_RESOURCE_SAMPLE_SECONDS: '0',
        HIVE_DOCKER_MEMORY_FIXTURE: run,
        ...overrides,
      },
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    const calls = fs.readFileSync(path.join(run, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
    return { result, calls };
  };

  for (const store of ['host', 'docker', 'containerd']) {
    const { result, calls } = runBuild(store, false, ['standard'], { LOW_SPACE: store });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(store + ' .*insufficient', 'i'));
    assert.match(result.stdout, /transient/);
    assert.ok(!calls.some(({ args }) => ['build', 'pull', 'prune'].some(word => args.includes(word))));
  }
  for (const onActions of [true, false]) {
    const { result, calls } = runBuild(String(onActions), onActions);
    assert.equal(result.status, 0, `${onActions ? 'CI' : 'local'} build: ${result.error || ''}\n${result.stdout}\n${result.stderr}`);
    const builds = calls.filter(call => call.name === 'docker' && call.args[0] === 'build');
    assert.equal(builds.length, 2, 'Both image variants must still be built');
    assert.ok(
      builds.every(call => call.args.includes('HIVE_MIND_INSTALL_SOURCE=true')),
      'Both variants must install the checked-out branch'
    );
    if (onActions) {
      const reload = calls.findIndex(call => call.name === 'sudo' && call.args.includes('daemon-reload'));
      const restarts = calls.map((call, index) => (call.name === 'sudo' && call.args.includes('restart') ? index : -1)).filter(index => index >= 0);
      assert.equal(restarts.length, builds.length, 'restart to apply the policy and between builds sharing a daemon');
      assert.ok(reload >= 0 && restarts[0] > reload, 'reload the daemon policy before the first restart');
      for (const [index, build] of builds.entries()) assert.ok(calls.indexOf(build) > restarts[index], 'restart Docker before each exporter starts');
    } else {
      assert.ok(!calls.some(call => call.name === 'sudo'), 'Local builds must leave the user daemon unchanged');
    }
  }
  console.log('PASS: CI exporter memory policy is active before both builds; local daemons remain unchanged.');

  for (const [variant, tag] of [
    ['standard', 'konard/hive-mind:test'],
    ['dind', 'konard/hive-mind-dind:test'],
  ]) {
    const { result, calls } = runBuild(variant, true, [variant]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const builds = calls.filter(call => call.name === 'docker' && call.args[0] === 'build');
    assert.deepEqual(
      builds.map(call => call.args[call.args.indexOf('-t') + 1]),
      [tag]
    );
    assert.equal(calls.filter(call => call.name === 'sudo' && call.args.includes('restart')).length, 1, 'a one-image job only restarts Docker to configure its memory policy');
  }

  const badBuild = runBuild('coolify-build-error', false, ['coolify'], { HIVE_DOCKER_BUILD_LOG_ERROR: 'true' });
  assert.equal(badBuild.result.status, 1, 'Coolify rejects a build log with an unbound variable even when Docker exits zero');
  assert.match(badBuild.result.stdout, /ERROR: Unbound variable error detected/u);
  assert.ok(
    badBuild.calls.every(call => call.args[0] !== 'run' || call.args.includes('df')),
    'Coolify stops before runtime checks when its build log fails'
  );

  const missingLanguage = runBuild('coolify-missing-language', false, ['coolify'], { HIVE_COOLIFY_OCR_LANGUAGES: 'eng' });
  assert.equal(missingLanguage.result.status, 1, 'Coolify rejects the finished image when Russian OCR data is missing');
  assert.match(missingLanguage.result.stderr, /Coolify image is missing Tesseract language data for rus/u);

  const healthy = runBuild('coolify-healthy', false, ['coolify'], { HIVE_COOLIFY_OCR_LANGUAGES: 'eng\nrus' });
  assert.equal(healthy.result.status, 0, `${healthy.result.stdout}\n${healthy.result.stderr}`);
  const runtime = healthy.calls.find(call => call.name === 'docker' && call.args[0] === 'run' && !call.args.includes('df'));
  assert.deepEqual(runtime?.args.slice(0, 9), ['run', '--rm', '--network', 'none', '--user', 'box', '--entrypoint', 'bash', 'hive-mind-coolify:test']);
  console.log('PASS: Coolify checks the build log and OCR packages in the finished image.');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
