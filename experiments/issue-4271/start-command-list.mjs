import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const packagePath = process.argv[2];
const repairCli = process.argv[3];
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
    START_APP_FOLDER: path.join(fixture, '.start-command'),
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

  const { enrichDetachedStatus } = require('../lib/status-formatter.js');
  const oom = new ExecutionRecord({
    status: ExecutionStatus.EXECUTED,
    exitCode: 137,
    oomKilled: true,
    cgroupMemory: { oomKills: 1, limitBytes: 1024, peakBytes: 1024 },
    command: 'true',
  });
  assert.equal(enrichDetachedStatus(oom).options.exitEvidence.mainOom, true);

  const detached = new ExecutionRecord({
    status: ExecutionStatus.EXECUTING,
    startTime: '2026-01-01T00:00:00.000Z',
    command: 'true',
    options: { isolated: 'docker', isolationMode: 'detached', containerId: 'running-fixture' },
  });
  store.save(detached);
  const originalDockerBin = process.env.START_DOCKER_BIN;
  process.env.START_DOCKER_BIN = docker;
  try {
    await fs.writeFile(docker, '#!/bin/sh\necho "running false"\n');
    assert.equal(store.cleanupStale().cleaned, 0);
    assert.equal(store.get(detached.uuid).status, ExecutionStatus.EXECUTING);
    await fs.writeFile(docker, '#!/bin/sh\necho "exited false"\n');
    assert.equal(store.cleanupStale().cleaned, 1);
    assert.equal(store.get(detached.uuid).status, ExecutionStatus.EXECUTED);
  } finally {
    if (originalDockerBin === undefined) delete process.env.START_DOCKER_BIN;
    else process.env.START_DOCKER_BIN = originalDockerBin;
  }
  console.log('start-command preserves detached tasks and recognizes exhausted memory after exit.');

  if (repairCli) {
    const appFolder = path.join(fixture, 'repair-store');
    const repairStore = new ExecutionStore({ appFolder, useLinks: true });
    const { buildResumedSessionName, buildSnapshotImageName } = require('../lib/execution-resume.js');
    const { buildCommandHandoffArgs, commandHandoffPath } = require('../lib/docker-command-handoff.js');
    const sessionName = 'repair-fixture';
    const resumedName = buildResumedSessionName(sessionName, 1);
    const snapshotImage = buildSnapshotImageName(sessionName, 1);
    const record = new ExecutionRecord({
      status: ExecutionStatus.EXECUTED,
      endTime: '2026-01-01T00:00:00.000Z',
      exitCode: 137,
      command: 'true',
      options: { isolated: 'docker', isolationMode: 'detached', sessionName },
    });
    repairStore.save(record);
    const id = 'a'.repeat(64);
    const container = {
      Id: id,
      Name: `/${resumedName}`,
      State: { Running: true, StartedAt: '2026-01-01T00:01:00.000Z' },
      Config: {
        Image: snapshotImage,
        Cmd: buildCommandHandoffArgs(['sh', '-c', record.command], commandHandoffPath(resumedName)),
        Labels: {
          'start-command.uuid': record.uuid,
          'start-command.root-session': sessionName,
          'start-command.session': resumedName,
          'start-command.resume-count': '1',
          'start-command.snapshot-image': snapshotImage,
        },
      },
    };
    await fs.symlink(cli, path.join(fixture, '$'));
    await fs.writeFile(docker, `#!/bin/sh\ncase "$1" in\n  ps) echo '${id}';;\n  inspect) cat "$(dirname "$0")/container.json";;\n  *) exit 1;;\nesac\n`);
    await fs.writeFile(path.join(fixture, 'container.json'), JSON.stringify([container]));
    const result = execFileSync('node', [repairCli, record.uuid], { env: { ...env, PATH: `${fixture}:${env.PATH}`, START_APP_FOLDER: appFolder }, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(result).outcomes, [{ uuid: record.uuid, container: resumedName, state: 'eligible' }]);
    assert.equal(repairStore.get(record.uuid).status, ExecutionStatus.EXECUTED);
    console.log('Hive Manager recognizes an eligible detached resume in the bundled start-command store.');
  }
} finally {
  await fs.rm(fixture, { recursive: true, force: true });
}
