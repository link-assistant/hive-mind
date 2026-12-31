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
  const { failLaunchedPersistence, retryLaunch } = require('../lib/launch-persistence.js');
  const journaled = typeof retryLaunch === 'function';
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

  // A list of removed tasks used to perform a full save and three clink
  // calls per task under executions.lock. Exercise the installed formatter.
  const { LockManager } = require('../lib/execution-store.js');
  const { listExecutions, queryStatus } = require('../lib/status-formatter.js');
  const observations = [1, 2].map(n => new ExecutionRecord({ status: 'executed', exitCode: 0, options: { isolated: 'docker', isolationMode: 'detached', containerId: 'gone-' + n } }));
  for (const record of observations) store.save(record);
  const oldDocker = process.env.START_DOCKER_BIN;
  const write = store.writeLinoRecords.bind(store);
  const acquire = LockManager.prototype.acquire;
  const originalMirror = store.writeLinksRecord;
  let writes = 0;
  let attempts = 0;
  let mirrored = false;
  try {
    process.env.START_DOCKER_BIN = docker;
    store.writeLinoRecords = records => {
      writes++;
      return write(records);
    };
    const busy = new LockManager(store.lockFilePath);
    assert.ok(busy.acquire());
    try {
      assert.match(queryStatus(store, observations[0].uuid, 'json').output, /removed/);
      assert.equal(writes, 0);
      if (journaled) assert.equal(store.get(observations[0].uuid).containerState, 'removed');
      else {
        // Simulate a writer winning after the observation's existence check.
        const contender = new LockManager(store.lockFilePath);
        contender.sleep = () => assert.fail('observation lock must never sleep');
        assert.equal(contender.tryAcquire(), false);
      }
    } finally {
      busy.release();
    }
    // A millisecond can elapse between entering acquire() and checking its
    // deadline. The legacy backport must still try the free lock exactly once.
    const now = Date.now;
    let tick = now();
    try {
      if (!journaled) Date.now = () => ++tick;
      assert.ok(listExecutions(store, 'json').success);
    } finally {
      Date.now = now;
    }
    // 1.1.0 appends observations without touching executions.lock. The
    // next writer folds them into the canonical execution records.
    assert.equal(writes, journaled ? 0 : 1);
    for (const record of observations) assert.equal(store.get(record.uuid).containerState, 'removed');

    LockManager.prototype.acquire = function (...args) {
      if (this.lockFilePath === store.lockFilePath && ++attempts === 1) return false;
      return acquire.apply(this, args);
    };
    store.useLinks = true;
    store.writeLinksRecord = () => {
      mirrored = true;
      return true;
    };
    const launched = new ExecutionRecord({ options: { isolated: 'docker', isolationMode: 'detached', launchPending: false } });
    if (journaled) retryLaunch(() => store.save(launched));
    else store.save(launched);
    assert.equal(attempts, 2);
    assert.ok(mirrored);
    assert.equal(writes, journaled ? 1 : 2);
    for (const record of observations) assert.equal(store.get(record.uuid).containerState, 'removed');
    assert.equal(store.get(launched.uuid).options.launchPending, false);
  } finally {
    store.useLinks = false;
    store.writeLinksRecord = originalMirror;
    store.writeLinoRecords = write;
    LockManager.prototype.acquire = acquire;
    if (oldDocker === undefined) delete process.env.START_DOCKER_BIN;
    else process.env.START_DOCKER_BIN = oldDocker;
  }
  console.log('Docker observations avoid busy stores and allow a transient launch retry.');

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

  // The launch reservation survived a failed post-start database write.
  // Both entry points must independently persist Docker's terminal state.
  const session = '6c41f37e-b240-45ae-89d4-8030e9cd8ce4';
  const id = 'b'.repeat(64);
  const started = '2026-12-23T13:58:17.734Z';
  const finished = '2026-12-23T13:59:48.084Z';
  const stale = new ExecutionRecord({
    uuid: 'ecb20164-8b9f-4373-be62-1a2071d7aa7b',
    startTime: '2026-12-23T13:58:17.603Z',
    options: { isolated: 'docker', isolationMode: 'detached', sessionName: session, launchPending: true, launchOwner: { hostname: os.hostname(), pid: 2147483647 } },
  });
  store.save(stale);
  const failed = store.get(stale.uuid);
  await fs.writeFile(docker, '#!/bin/sh\necho "Error: No such container" >&2\nexit 1\n');
  const failure = new Error('Failed to acquire lock for database write');
  const warning = failLaunchedPersistence(
    {
      appFolder: store.appFolder,
      lockFilePath: store.lockFilePath,
      save: () => {
        throw failure;
      },
    },
    failed,
    () => ({ success: true }),
    failure
  );
  assert.equal(JSON.parse(warning).running, false);
  execFileSync(process.execPath, [cli, '--status', stale.uuid, '--output-format', 'json'], { env });
  assert.equal(store.get(stale.uuid).status, 'executed');
  assert.equal(store.get(stale.uuid).options.launchPending, false);

  // Reusing a terminal attempt for a new reservation must not overwrite
  // its exit evidence. Start each independent check with a clean store.
  assert.ok(store.delete(stale.uuid));
  const state = { Status: 'exited', Running: false, ExitCode: 137, StartedAt: started, FinishedAt: finished };
  await fs.writeFile(
    docker,
    `#!/bin/sh
case "$*" in
  *--format*json*) echo '${id} /${session} ${stale.uuid} ${session} ${JSON.stringify(state)}' ;;
  *json*) echo '${JSON.stringify([id, '/' + session, stale.uuid, session, state])}' ;;
  *State.Pid*) echo '/${session} ${id} 0 false 137 false ${started} ${finished} exited false' ;;
  *) exit 1 ;;
esac
`
  );
  const query = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--output-format', 'json'], { env, encoding: 'utf8' }));
  await fs.symlink(cli, path.join(fixture, '$'));
  const checkStatus = [() => query('--status', stale.uuid), () => query('--list').executions.find(item => item.uuid === stale.uuid)];
  if (repairCli) {
    const manager = path.resolve(path.dirname(repairCli), '..', 'cli.sh');
    checkStatus.push(() => JSON.parse(execFileSync('bash', [manager, 'tasks', 'status', session, '--output-format', 'json'], { env: { ...env, PATH: `${fixture}:${env.PATH}` }, encoding: 'utf8' })));
  }
  for (const check of checkStatus) {
    store.save(stale);
    const result = check();
    for (const record of [result, store.get(stale.uuid)]) {
      assert.equal(record.status, 'executed');
      assert.equal(record.exitCode, 137);
      assert.equal(record.options.launchPending, false);
      assert.equal(record.endTime, finished);
      assert.equal(record.containerStartedAt, started);
    }
    assert.ok(store.delete(stale.uuid));
  }
  stale.options.launchOwner.pid = process.pid;
  store.save(stale);
  query('--status', session);
  assert.equal(store.get(stale.uuid).options.launchPending, true, 'preserve an active reservation');
  stale.options.launchOwner.pid = 2147483647;
  store.save(stale);
  await fs.writeFile(
    docker,
    `#!/bin/sh\ncase "$*" in
  *--format*json*) echo '${id} /${session} another-execution ${session} ${JSON.stringify(state)}' ;;
  *json*) echo '${JSON.stringify([id, '/' + session, 'another-execution', session, state])}' ;;
esac\n`
  );
  query('--status', session);
  assert.equal(store.get(stale.uuid).options.launchPending, true, 'reject a reused container name');
  console.log('Status and list reconcile only abandoned, matching Docker launch reservations.');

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
