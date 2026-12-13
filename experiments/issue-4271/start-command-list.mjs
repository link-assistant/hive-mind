import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const packagePath = process.argv[2];
if (!packagePath) throw new Error('Provide the installed start-command package directory.');
const cli = path.resolve(packagePath, 'src', 'bin', 'cli.js');
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-start-list-'));
try {
  const docker = path.join(fixture, 'docker');
  await fs.writeFile(docker, '#!/bin/sh\necho "Error: No such object: removed-fixture" >&2\nexit 1\n', { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: fixture,
    USERPROFILE: fixture,
    XDG_CONFIG_HOME: path.join(fixture, '.config'),
    XDG_DATA_HOME: path.join(fixture, '.local', 'share'),
    XDG_STATE_HOME: path.join(fixture, '.local', 'state'),
    START_DOCKER_BIN: docker,
  };
  const require = createRequire(cli);
  const { ExecutionStore, ExecutionRecord, ExecutionStatus } = require('../lib/execution-store.js');
  const store = new ExecutionStore({ appFolder: path.join(fixture, '.start-command'), useLinks: false });
  const list = format => execFileSync(process.execPath, [cli, '--list', ...format], { env, encoding: 'utf8' });

  for (const format of [[], ['--output-format', 'json']]) {
    const record = new ExecutionRecord({
      status: ExecutionStatus.EXECUTED,
      endTime: '2026-01-01T00:00:00.000Z',
      exitCode: 0,
      command: 'true',
      options: { isolated: 'docker', isolationMode: 'detached', containerId: 'removed-fixture' },
    });
    store.save(record);
    const firstListing = list(format);
    const firstObservation = store.get(record.uuid).containerRemovedObservedAt;
    assert.ok(firstObservation, 'the first listing must persist the removal observation');
    assert.ok(firstListing.includes(firstObservation));

    const entries = JSON.parse(list(['--output-format', 'json'])).executions;
    const listed = entries.find(item => item.uuid === record.uuid);
    assert.equal(listed.containerState, 'removed');
    assert.equal(listed.containerRemovedObservedAt, firstObservation);
    assert.equal(store.get(record.uuid).containerRemovedObservedAt, firstObservation);
  }
  console.log('start-command preserves the first Docker removal timestamp in execution listings.');
} finally {
  await fs.rm(fixture, { recursive: true, force: true });
}
