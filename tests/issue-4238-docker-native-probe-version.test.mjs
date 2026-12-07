/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const verifyContainers = fileURLToPath(new URL('../scripts/docker-pr-verify-containers.sh', import.meta.url));

test('both Docker images receive the release recipe version for the native Codex probes', { timeout: 5000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-docker-probe-version-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.mkdir(path.join(root, 'src/native-codex'), { recursive: true });
  const version = '0.999.0';
  const dockerLog = path.join(root, 'docker.jsonl');
  await Promise.all([fs.writeFile(path.join(root, 'Dockerfile'), 'ARG HIVE_MIND_BOX_IMAGE=base\n'), fs.writeFile(path.join(root, 'Dockerfile.dind'), 'ARG HIVE_MIND_BOX_IMAGE=base-dind\n'), fs.writeFile(path.join(root, 'src/native-codex/recipe.json'), JSON.stringify({ version })), fs.writeFile(path.join(root, 'scripts/verify-dind-exec-defaults.sh'), ''), fs.writeFile(path.join(root, 'scripts/docker-pr-verify-mount-backing.mjs'), ''), fs.writeFile(path.join(root, 'docker'), '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.DOCKER_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\n', { mode: 0o700 })]);

  await promisify(execFile)('bash', [verifyContainers], {
    cwd: root,
    env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}`, DOCKER_LOG: dockerLog, IMAGE_NAME: 'candidate', DIND_IMAGE_NAME: 'candidate-dind', CODEX_PROBE_VERSION: '0.164.0' },
  });
  const calls = (await fs.readFile(dockerLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const nativeProbes = calls.filter(args => args.some(arg => arg.endsWith(':/hive-native-probes:ro')));
  assert.equal(nativeProbes.length, 2);
  for (const [index, tag] of ['candidate:test', 'candidate-dind:test'].entries()) {
    const args = nativeProbes[index];
    assert.ok(args.includes(tag));
    assert.equal(args[args.indexOf('--env') + 1], `CODEX_PROBE_VERSION=${version}`, tag);
    const command = args.at(-1);
    assert.match(command, /node --max-old-space-size=128 \/hive-native-probes\/probe-formal-ai-codex-auth\.mjs/u);
    assert.match(command, /python3 \/hive-native-probes\/probe-codex-native-auth-identity\.py/u);
    assert.match(command, /python3 \/hive-native-probes\/probe-codex-native-limits-generation\.py/u);
  }
});
