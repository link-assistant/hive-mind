/**
 * @hive-mind-test-suite default
 *
 * Issue #4261, Section 11: hive-manager task cleanup and hive-cleanup.
 * Docker, `$` and process checks are all mocked; nothing real is run or killed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DOCKER_SOCKET_PERMISSION_HINT, isDockerSocketPermissionError, probeDockerAccess } from '../src/docker-socket-access.lib.mjs';
import { readTaskOwnerNamespace, recordTaskOwnerNamespace } from '../src/task-owner-namespace.lib.mjs';
import { classifyExecutingRecord, classifyExecutingRecords, compareTaskOwner, formatStaleReport, UNKNOWN_DIFFERENT_NAMESPACE, UNKNOWN_NAMESPACE_NOT_RECORDED } from '../src/hive-manager/task/lib/stale-records.mjs';
import { parseCleanupArgs, planTargetedCleanup, runStartCommand, runTaskCleanup } from '../src/hive-manager/task/cleanup.mjs';
import { planDockerIsolationCleanup, summarizeDockerIsolationLeftBehind } from '../src/cleanup.lib.mjs';
import { listDockerIsolationContainersWithStatus, resolveCleanupLogFile } from '../src/cleanup.os.lib.mjs';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const PERMISSION_TEXT = 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock';
const HOST = { hostname: 'host', pidNamespace: 'pid:[4026531836]', pid: 1 };
const BOT = { hostname: 'bot', pidNamespace: 'pid:[4026532999]' };

function sink() {
  let text = '';
  return {
    write: chunk => (text += chunk),
    get text() {
      return text;
    },
  };
}

function record(uuid, extra = {}) {
  return { uuid, status: 'executing', pid: 4242, platform: 'linux', startTime: new Date(NOW - 10 * 60 * 1000).toISOString(), logPath: `/logs/${uuid}.log`, options: { isolated: 'docker', sessionName: uuid, keepContainer: true }, ...extra };
}

function deps(overrides = {}) {
  return {
    self: HOST,
    now: NOW,
    platform: 'linux',
    isAlive: () => false, // every PID looks dead from here, like the host in the issue
    inspectContainer: async () => ({ state: null, error: null, permissionDenied: false }),
    logActivity: async () => null,
    readOwner: async () => null,
    ...overrides,
  };
}

test('compareTaskOwner: only the same host and PID namespace count as "same"', () => {
  assert.equal(compareTaskOwner(record(UUID_A), null, HOST), 'unknown');
  assert.equal(compareTaskOwner(record(UUID_A), BOT, HOST), 'different');
  assert.equal(compareTaskOwner(record(UUID_A), { hostname: 'host', pidNamespace: 'pid:[1]' }, HOST), 'different');
  assert.equal(compareTaskOwner(record(UUID_A), { hostname: 'host', pidNamespace: null }, HOST), 'unknown');
  assert.equal(compareTaskOwner(record(UUID_A), { hostname: 'host', pidNamespace: HOST.pidNamespace, recordedAt: new Date(NOW).toISOString() }, HOST), 'same');
  const resumedLater = record(UUID_A, { attempt: { startedAt: new Date(NOW + 1000).toISOString() } });
  assert.equal(compareTaskOwner(resumedLater, { hostname: 'host', pidNamespace: HOST.pidNamespace, recordedAt: new Date(NOW).toISOString() }, HOST), 'unknown');
});

test('a dead-looking PID from another PID namespace is unknown, not stale', async () => {
  const item = await classifyExecutingRecord(record(UUID_A), deps({ readOwner: async () => BOT }));
  assert.equal(item.state, 'unknown');
  assert.equal(item.status, UNKNOWN_DIFFERENT_NAMESPACE);

  const unrecorded = await classifyExecutingRecord(record(UUID_A), deps());
  assert.equal(unrecorded.state, 'unknown');
  assert.equal(unrecorded.status, UNKNOWN_NAMESPACE_NOT_RECORDED);
});

test('container state and log activity decide when the PID cannot be trusted', async () => {
  const running = await classifyExecutingRecord(record(UUID_A), deps({ readOwner: async () => BOT, inspectContainer: async () => ({ state: 'running', error: null, permissionDenied: false }) }));
  assert.equal(running.state, 'active');

  const gone = await classifyExecutingRecord(record(UUID_A), deps({ readOwner: async () => BOT, inspectContainer: async () => ({ state: 'missing', error: null, permissionDenied: false }) }));
  assert.equal(gone.state, 'stale');
  assert.match(gone.reason, /no longer exists/);

  const logging = await classifyExecutingRecord(record(UUID_A), deps({ readOwner: async () => BOT, logActivity: async () => NOW - 60 * 1000 }));
  assert.equal(logging.state, 'active');
});

test('a dead PID recorded in this PID namespace is stale; a live one is active', async () => {
  const owner = { hostname: 'host', pidNamespace: HOST.pidNamespace, recordedAt: new Date(NOW - 20 * 60 * 1000).toISOString() };
  const dead = await classifyExecutingRecord(record(UUID_A, { options: {} }), deps({ readOwner: async () => owner }));
  assert.equal(dead.state, 'stale');
  assert.match(dead.reason, /process 4242 no longer running \(recorded in this PID namespace\)/);

  const alive = await classifyExecutingRecord(record(UUID_A, { options: {} }), deps({ readOwner: async () => owner, isAlive: () => true }));
  assert.equal(alive.state, 'active');
});

test('the dry-run report shows unknown tasks separately and never as stale', async () => {
  const records = [record(UUID_A), record(UUID_B, { status: 'executed' })];
  const groups = await classifyExecutingRecords(records, deps({ readOwner: async () => BOT }));
  assert.equal(groups.stale.length, 0);
  assert.equal(groups.unknown.length, 1);
  assert.equal(groups.unconfirmedByNaive.length, 1, 'start-command would have called it stale');
  const report = formatStaleReport(groups, { dryRun: true });
  assert.match(report, /No stale records found\./);
  assert.match(report, /NOT counted as stale/);
  assert.ok(report.includes(`Status: ${UNKNOWN_DIFFERENT_NAMESPACE}`));
  assert.ok(report.includes('recorded on bot pid:[4026532999]; this check runs on host pid:[4026531836]'));
});

test('tasks cleanup without a UUID refuses to run `$ --cleanup` when it would hit unconfirmed tasks', async () => {
  const records = [record(UUID_A, { options: { isolated: 'docker', sessionName: UUID_A } }), record(UUID_B)];
  const calls = [];
  const out = sink();
  const err = sink();
  const code = await runTaskCleanup(['--apply'], {
    stdout: out,
    stderr: err,
    listRecords: async () => records,
    classify: deps({ readOwner: async () => BOT, inspectContainer: async name => ({ state: name === UUID_A ? 'missing' : null, error: null, permissionDenied: false }) }),
    runStart: args => calls.push(args),
  });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.match(out.text, /Found 1 stale record\(s\):/);
  assert.match(err.text, /refusing to run `\$ --cleanup`/);
  assert.ok(err.text.includes(UUID_B));
});

test('tasks cleanup without a UUID delegates when every naive-stale record is confirmed', async () => {
  const calls = [];
  const code = await runTaskCleanup(['--apply'], {
    stdout: sink(),
    stderr: sink(),
    listRecords: async () => [record(UUID_A)],
    classify: deps({ readOwner: async () => BOT, inspectContainer: async () => ({ state: 'exited', error: null, permissionDenied: false }) }),
    runStart: args => (calls.push(args), 0),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [['--cleanup']]);
});

test('a Docker permission error during the stale check is reported with a hint', async () => {
  const err = sink();
  const out = sink();
  await runTaskCleanup([], { stdout: out, stderr: err, listRecords: async () => [record(UUID_A)], classify: deps({ readOwner: async () => BOT, inspectContainer: async () => ({ state: null, error: PERMISSION_TEXT, permissionDenied: true }) }) });
  assert.ok(err.text.includes(DOCKER_SOCKET_PERMISSION_HINT));
  assert.match(out.text, /Docker socket access was denied/);
});

test('targeted cleanup: permission-denied probe stops before `$` and prints the hint', async () => {
  const err = sink();
  const calls = [];
  const code = await runTaskCleanup([UUID_A], {
    stdout: sink(),
    stderr: err,
    readRecord: async () => record(UUID_A),
    probeDocker: () =>
      probeDockerAccess({
        exec: () => {
          throw Object.assign(new Error('Command failed'), { stderr: PERMISSION_TEXT });
        },
      }),
    retainedReason: async () => null,
    runStart: args => calls.push(args),
  });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.match(err.text, /Docker socket access denied: permission denied/);
  assert.ok(err.text.includes('"docker" group'));
  assert.ok(err.text.includes('sudo'));
});

test('planTargetedCleanup keeps, refuses or discards a retained container', () => {
  const base = { record: record(UUID_A), retained: 'retained for resume by the bot', dockerAccess: { ok: true } };
  const keep = planTargetedCleanup({ ...base, dryRun: true, discardRetained: false });
  assert.equal(keep.action, 'keep');
  assert.match(keep.lines.join('\n'), /Would keep it.*\n.*--discard-retained/s);

  assert.equal(planTargetedCleanup({ ...base, dryRun: false, discardRetained: false }).action, 'refuse');

  const preview = planTargetedCleanup({ ...base, dryRun: true, discardRetained: true });
  assert.equal(preview.action, 'discard');
  assert.match(preview.lines[0], new RegExp(`^Would discard retained container ${UUID_A} of execution ${UUID_A}`));
  assert.match(preview.lines[1], /No backup is made/);

  const plain = planTargetedCleanup({ record: record(UUID_A, { options: { isolated: 'docker', sessionName: UUID_A } }), dryRun: true, discardRetained: false, retained: null, dockerAccess: { ok: true } });
  assert.equal(plain.action, 'passthrough');
});

test('targeted cleanup with --discard-retained runs `$ --cleanup UUID` and keeps other flags', async () => {
  const calls = [];
  const out = sink();
  const code = await runTaskCleanup(['--apply', UUID_A, '--discard-retained', '--verbose'], {
    stdout: out,
    stderr: sink(),
    readRecord: async () => record(UUID_A),
    probeDocker: () => ({ ok: true }),
    retainedReason: async () => 'retained for resume by the bot',
    runStart: args => (calls.push(args), 0),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [['--cleanup', UUID_A, '--verbose']]);
  assert.match(out.text, /^Discarding retained container/);
  assert.deepEqual(parseCleanupArgs(['--discard-retained']), { apply: false, discardRetained: true, help: false, target: null, passthrough: [] });
  const err = sink();
  assert.equal(await runTaskCleanup(['--discard-retained'], { stdout: sink(), stderr: err }), 1);
  assert.match(err.text, /needs the UUID/);
});

test('runStartCommand replays `$` output and explains a socket permission failure', () => {
  const out = sink();
  const err = sink();
  const status = runStartCommand(['--cleanup', UUID_A], { spawn: () => ({ status: 1, stdout: 'Retained container\n', stderr: `${PERMISSION_TEXT}\nError: 1 Docker object(s) retained; nothing was forced.\n` }), stdout: out, stderr: err });
  assert.equal(status, 1);
  assert.equal(out.text, 'Retained container\n');
  assert.match(err.text, /nothing was forced\.\nhive-manager: Docker socket access denied/);
});

test('owner namespace files round-trip and reject other UUIDs', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'issue-4261-owner-'));
  try {
    assert.equal(await recordTaskOwnerNamespace(UUID_A, { folder, owner: { ...BOT, pid: 7 }, now: () => NOW }), true);
    const owner = await readTaskOwnerNamespace(UUID_A, { folder });
    assert.deepEqual(owner, { uuid: UUID_A, hostname: 'bot', pidNamespace: BOT.pidNamespace, launcherPid: 7, recordedAt: new Date(NOW).toISOString() });
    assert.equal(await readTaskOwnerNamespace(UUID_B, { folder }), null);
    assert.equal(await recordTaskOwnerNamespace('../escape', { folder, owner: BOT }), false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('hive-cleanup reports a Docker permission error instead of "(none detected)"', async () => {
  assert.equal(isDockerSocketPermissionError(PERMISSION_TEXT), true);
  assert.equal(isDockerSocketPermissionError('Cannot connect to the Docker daemon. Is the docker daemon running?'), false);
  const denied = await listDockerIsolationContainersWithStatus({
    exec: () => {
      throw Object.assign(new Error('Command failed'), { stderr: PERMISSION_TEXT });
    },
    loadProtected: async () => new Set(),
  });
  assert.equal(denied.permissionDenied, true);
  assert.match(denied.error, /Docker socket access denied/);

  const missing = await listDockerIsolationContainersWithStatus({
    exec: () => {
      throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.deepEqual(missing, { containers: [], error: null, permissionDenied: false });

  const listed = await listDockerIsolationContainersWithStatus({ exec: () => `${JSON.stringify({ Names: UUID_A, State: 'exited', Status: 'Exited (137) 1 hour ago' })}\n`, loadProtected: async () => new Set([UUID_A]) });
  assert.equal(listed.error, null);
  assert.equal(listed.containers.length, 1);
  assert.equal(listed.containers[0].retainForResume, true);
});

test('hive-cleanup summarizes failed containers left behind by --docker-isolation=succeeded', () => {
  const containers = [
    { name: UUID_A, state: 'exited', status: 'Exited (137) 1 hour ago', exitCode: 137 },
    { name: UUID_B, state: 'exited', status: 'Exited (0) 1 hour ago', exitCode: 0 },
  ];
  const plan = planDockerIsolationCleanup({ containers, mode: 'succeeded' });
  const summary = summarizeDockerIsolationLeftBehind(plan);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.names, [UUID_A]);
  assert.match(summary.lines.join('\n'), /--docker-isolation=all/);
  assert.equal(summarizeDockerIsolationLeftBehind(planDockerIsolationCleanup({ containers, mode: 'all' })), null);
});

test('hive-cleanup writes its log under ~/.hive-mind/logs, or the temp dir when that fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'issue-4261-home-'));
  try {
    const file = await resolveCleanupLogFile({ timestamp: 'T', env: {}, homedir: () => home, tmpdir: () => '/tmp-fallback' });
    assert.equal(file, join(home, '.hive-mind', 'logs', 'cleanup-T.log'));
    const fallback = await resolveCleanupLogFile({
      timestamp: 'T',
      env: {},
      homedir: () => home,
      tmpdir: () => '/tmp-fallback',
      fsImpl: {
        mkdir: async () => {
          throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        },
      },
    });
    assert.equal(fallback, join('/tmp-fallback', 'cleanup-T.log'));
    assert.equal(await resolveCleanupLogFile({ timestamp: 'T', env: { HIVE_MIND_LOG_DIR: join(home, 'custom') }, homedir: () => home }), join(home, 'custom', 'cleanup-T.log'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
