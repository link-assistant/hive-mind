import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packagePath = process.argv[2];
if (!packagePath) throw new Error('Provide the installed start-command@0.46.0 package directory.');
const source = path.resolve(packagePath);
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-start-list-'));
try {
  const installation = path.join(fixture, 'start-command');
  await fs.mkdir(installation);
  await fs.cp(path.join(source, 'src'), path.join(installation, 'src'), { recursive: true });
  await fs.copyFile(path.join(source, 'package.json'), path.join(installation, 'package.json'));
  await fs.symlink(path.join(source, 'node_modules'), path.join(installation, 'node_modules'), 'dir');
  const docker = path.join(fixture, 'docker');
  await fs.writeFile(docker, '#!/bin/sh\necho "Error: No such object: removed-fixture" >&2\nexit 1\n', { mode: 0o700 });
  const cli = path.join(installation, 'src', 'bin', 'cli.js');
  const appFolder = path.join(fixture, '.start-command');
  const env = {
    ...process.env,
    HOME: fixture,
    USERPROFILE: fixture,
    NODE_PATH: [path.dirname(source), process.env.NODE_PATH].filter(Boolean).join(path.delimiter),
    START_DOCKER_BIN: docker,
  };
  const require = createRequire(cli);
  const { ExecutionStore, ExecutionRecord, ExecutionStatus } = require('../lib/execution-store.js');
  const store = new ExecutionStore({ appFolder, useLinks: false });
  const record = new ExecutionRecord({
    status: ExecutionStatus.EXECUTED,
    endTime: '2026-01-01T00:00:00.000Z',
    exitCode: 0,
    command: 'true',
    options: { isolated: 'docker', isolationMode: 'detached', containerId: 'removed-fixture' },
  });
  store.save(record);
  const list = () => {
    const stdout = execFileSync(process.execPath, [cli, '--list', '--output-format', 'json'], { env, encoding: 'utf8' });
    const output = JSON.parse(stdout);
    const result = output.executions.find(item => item.uuid === record.uuid);
    assert.equal(result.containerState, 'removed');
    assert.ok(result.containerRemovedObservedAt);
    return result.containerRemovedObservedAt;
  };
  assert.notEqual(list(), list());
  assert.equal(store.get(record.uuid).containerRemovedObservedAt, undefined);

  const patch = fileURLToPath(new URL('../../scripts/patch-start-command-list.mjs', import.meta.url));
  execFileSync(process.execPath, [patch, installation]);
  const firstObservation = list();
  assert.equal(list(), firstObservation);
  assert.equal(store.get(record.uuid).containerRemovedObservedAt, firstObservation);
  console.log('The patched start-command CLI preserves the first container removal observation.');
} finally {
  await fs.rm(fixture, { recursive: true, force: true });
}
