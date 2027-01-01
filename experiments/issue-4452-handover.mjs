// Local integration replay. Requires start-command and Screen, tmux or the Docker mount fixture.
// Polling, memory events, external posts and package staging are simulated. The worker,
// supervisor, session store, checkpoint, monitor and process changes are real.
import process from 'node:process';
import console from 'node:console';
import { createInterface } from 'node:readline';
import { serveController } from '../src/hive-manager/maintenance/controller-server.mjs';
import { promisify } from 'node:util';
import { execFile, fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, appendFile, unlink, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { watch, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createController } from '../src/hive-manager/maintenance/controller.mjs';
import { superviseController } from '../src/lib/telegram/state/handover.mjs';
import { createBotInstanceState, restoreQueuedTasks } from '../src/lib/telegram/state/instance-state.mjs';
import { createBotStateStore } from '../src/lib/telegram/state/state-store.mjs';
import { openIntake } from '../src/lib/telegram/state/intake.mjs';
import { parseTelegramLegacyMarkdown, renderProgressMarkdownV2 } from '../src/lib/telegram/messages/telegram-markdown-validator.mjs';
import { escapeMarkdown } from '../src/lib/telegram/messages/telegram-markdown.mjs';
import { launchRetryReason } from '../src/lib/queue/launch-retry.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';
import { observeMemory, reconcileToolMemory } from '../src/lib/sessions/memory-report.mjs';
import { createSessionPauseControls } from '../src/lib/sessions/pause.mjs';
import { createStopWatch } from '../src/lib/sessions/monitor/stop-watch.mjs';
import { requestLaunchStop, pendingLaunchStop } from '../src/lib/sessions/stop-request.mjs';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { getActiveSessions, monitorSessions, resumeTrackedSessions, setSessionStore } from '../src/lib/sessions/monitor/index.mjs';
import { buildDockerStartGatedCommand } from '../src/lib/docker/isolation/start-gate.mjs';
import { shellQuote } from '../src/lib/runtime/shell-command.mjs';
import { checkDockerDiskSpace, executeWithIsolation, querySessionStatus, findStartCommandBinary, finalizeDockerContainerStartGate } from '../src/lib/docker/isolation/index.mjs';

const session = process.connected ? process.argv[5] : 'handover-' + globalThis.crypto.randomUUID();
const docker = async (...args) => (await promisify(execFile)('docker', args)).stdout.trim();
const identity = () => docker('inspect', '--format', '{{.Id}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}}', session);
const held = session + '-held';
function dockerOptions(homeDir, sessionId) {
  const env = { PATH: process.env.PATH, HOME: homeDir, DOCKER_HOST: 'unix:///var/run/docker.sock', HIVE_MIND_DOCKER_ISOLATION_IMAGE: process.env.HIVE_HANDOVER_IMAGE, HIVE_MIND_DOCKER_ISOLATION_PULL: 'never' };
  return { backend: 'docker', sessionId, tool: 'agent', homeDir, env, containerResourceLimits: { memory: '128m' } };
}
async function launchPeer(home, id, command, hold = false) {
  const image = process.env.HIVE_HANDOVER_IMAGE;
  const { peerMemoryArgs, fixtureDocker } = await import('/lib/mounted-native-runtime.mjs');
  const limits = await peerMemoryArgs({ docker: fixtureDocker, image, bytes: 128 * 1024 ** 2 });
  if (limits.length) return executeWithIsolation('sh', ['-c', command], { ...dockerOptions(home, id), ...(hold && { stopPending: () => true }) });

  // The stock nested daemon can lack a delegated memory controller. Use
  // only a bounded synthetic shell peer there. Never relax solver policy.
  const task = 'sh -c ' + shellQuote('ulimit -d 131072 && ulimit -s 4096 || exit 125; ' + command);
  const gate = buildDockerStartGatedCommand(task, id, { failClosed: true });
  const binary = await findStartCommandBinary();
  await promisify(execFile)(binary, ['--isolated', 'docker', '--image', image, '--keep-container', '--shell', 'sh', '--detached', '--session', id, '--', gate]);
  if (!hold) assert.equal((await finalizeDockerContainerStartGate(id, { requireRelease: true })).released, true);
  return { success: true };
}

async function launchDocker(homeDir) {
  const image = process.env.HIVE_HANDOVER_IMAGE;
  assert.ok(image);
  const [root, driver] = (await docker('info', '--format', '{{.DockerRootDir}} {{.Driver}}')).split(' ');
  const disk = await checkDockerDiskSpace(false, { image, requireRoot: true });
  const expected = new Set(driver === 'overlayfs' ? [root, '/var/lib/containerd'] : [root]);
  if (disk === null && driver === 'overlayfs') {
    // Some nested daemons run containerd under the data root. Missing
    // external backing must be reported as unknown, never as free space.
    await assert.rejects(docker('run', '--rm', '--pull=never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--mount', 'type=bind,src=/var/lib/containerd,dst=/disk,readonly,bind-recursive=disabled', '--entrypoint', 'df', image, '-Pk', '/disk'), /bind source path does not exist.*\/var\/lib\/containerd/);
    console.log('Docker daemon has no separate containerd path. Disk coverage unknown.');
  } else {
    assert.equal(disk?.source, 'docker-daemon');
    assert.deepEqual(new Set(disk.samples.map(sample => sample.dataRoot)), expected);
    assert.ok(disk.availableGiB > 0);
    assert.equal(disk.availableGiB, Math.min(...disk.samples.map(sample => sample.availableGiB)));
    console.log('Verified Docker daemon space and inodes', disk.samples);
  }
  const command = 'cd /tmp || exit 1; i=0; while [ "$i" -lt 600 ]; do echo "$$ $i" >>progress; if [ -f release ]; then exit 0; fi; i=$((i+1)); sleep 0.1; done; exit 2';
  return launchPeer(homeDir, session, command);
}
// Keep the held launch separate from the live monitor so it cannot be
// counted as a running solver. Persist the manager request before apply.
const stopStore = dir => createSessionStore({ dir: join(dir, 'held') });
async function holdLaunch(dir, home) {
  const launch = await launchPeer(home, held, 'echo unexpected-launch', true);
  assert.ok(launch.success, launch.error);
  const row = await querySessionStatus(held);
  assert.ok(row.uuid && row.status === 'executing');
  const store = stopStore(dir);
  store.persist(held, { sessionId: held, executionUuid: row.uuid, launchPending: true, isolationBackend: 'docker' });
  await store.flush();
  await requestLaunchStop(held, true, 0);
}

async function checkStop(dir, rollback) {
  const store = stopStore(dir);
  const [entry] = await store.load({ strict: true });
  assert.equal(entry.sessionName, held);
  const sessions = new Map([[held, entry.sessionInfo]]);
  const getRunner = () => import('../src/lib/docker/isolation/index.mjs');
  const dispatched = [];
  const delivered = [];
  const controls = createSessionPauseControls({
    activeSessions: sessions,
    sessionsInFlight: new Set(),
    findSession: id => id === held && entry,
    getRunner,
    persist: (name, info) => store.persist(name, info),
    logEvent: (type, data) => {
      if (type === 'session_stop_dispatched') dispatched.push(data.executionUuid);
      if (type === 'session_stop_observed') {
        assert.ok(data.delivered && data.exited && !data.oom, JSON.stringify(data));
        delivered.push(data.executionUuid);
      }
    },
  });
  const scan = createStopWatch({
    sessions,
    getRunner,
    stop: controls.stopTrackedDockerSession,
    busy: new Set(),
    check: () => assert.fail('unexpected regular monitor'),
    onError: error => {
      throw error;
    },
  });
  await scan();
  await store.flush();
  assert.deepEqual(dispatched, rollback ? [] : [entry.sessionInfo.executionUuid]);
  assert.deepEqual(delivered, rollback ? [] : [entry.sessionInfo.executionUuid]);
  assert.ok(entry.sessionInfo.stopRequestedByUser && entry.sessionInfo.stopDeliveredAt);
  assert.equal(await pendingLaunchStop(held), null);
  assert.equal(await docker('inspect', '--format', '{{.State.Running}}', held), 'false');
  assert.doesNotMatch(await docker('logs', held), /unexpected-launch/);
  console.log('Held Docker launch', entry.sessionInfo.executionUuid, rollback ? 'remained stopped after rollback' : 'stopped once before gate release');
}

const waitFor = async state => {
  for (let i = 0; i < 50; i++) {
    const row = await querySessionStatus(session);
    if (row.status === state) return row;
    await delay(100);
  }
  throw new Error('Worker never reached ' + state);
};

const pending = ['retry', 'waiting'];
async function restoreQueue(dir, telegram, initial) {
  const intake = await openIntake(dir);
  telegram.restoreReceipt = id => intake.restore(10, id);
  telegram.reconcileReceipts = tasks => intake.reconcile(10, tasks);
  const instanceState = createBotInstanceState({ store: createBotStateStore({ dir }) });
  const queue = new SolveQueue({ autoStart: false });
  await instanceState.start({ queue, getActiveSessions, restore: tasks => restoreQueuedTasks({ tasks, queue, telegram, strict: true }) });
  if (initial) {
    for (const [index, id] of pending.entries()) {
      const url = 'https://github.com/example/repo/issues/' + (index + 1);
      const update = { update_id: index + 1, message: { message_id: index + 1, message_thread_id: 4, chat: { id: 10 }, from: { id: 11 }, text: '/solve ' + url, date: Math.floor(Date.now() / 1000) } };
      intake.capture(10, [update]);
      const receipt = intake.begin(10, update);
      assert.ok(receipt.claim());
      const item = queue.enqueue({ id, url, args: [url], createdAt: 2000 - 1000 * index, ctx: { intake: receipt, chat: update.message.chat, from: update.message.from, message: update.message, telegram } });
      item.messageInfo = { chatId: 10, messageId: 30 + index, messageThreadId: 4 };
      if (!index) {
        item.nextAttemptAt = Date.now() + 60000;
        item.launchHistory = ['sqlite-fork (SQLITE_BUSY)'];
        item.setWaiting(escapeMarkdown(launchRetryReason(item)));
      }
    }
  }
  assert.deepEqual(
    queue.queue.map(item => item.id),
    pending
  );
  assert.deepEqual(queue.queue[0].launchHistory, ['sqlite-fork (SQLITE_BUSY)']);
  assert.equal(queue.queue[0].waitingReason, escapeMarkdown(launchRetryReason(queue.queue[0])));
  for (const [index, item] of queue.queue.entries()) {
    assert.ok(item.ctx.intake);
    assert.equal(item.ctx.message.message_id, index + 1);
    assert.deepEqual(item.messageInfo, { chatId: 10, messageId: 30 + index, messageThreadId: 4 });
  }
  return {
    instanceState,
    async dispatch() {
      // Release capacity after rollback. The launch transport is simulated.
      const launched = [];
      queue.executeCallback = async item => {
        launched.push(item.id);
        return { success: true, sessionId: item.id, executionUuid: globalThis.crypto.randomUUID() };
      };
      for (const item of queue.queue) {
        assert.equal(queue.getToolQueue(item.tool).shift(), item);
        item.nextAttemptAt = 0;
        item.setStarting();
        await queue.executeItem(item);
        assert.equal(intake.restore(10, item.id), false);
      }
      assert.deepEqual(launched, pending);
      assert.ok(intake.health().recent.every(row => row.state === 'launched' && row.execution && row.launches.length === 1));
    },
    close: async () => {
      queue.stop();
      await instanceState.stop();
      intake.close();
    },
  };
}

async function owner(dir, version) {
  const lease = join(dir, 'poll');
  await writeFile(lease, String(process.pid), { flag: 'wx' });
  // Only the owner that acquired the exclusive lease can release it.
  const releaseLease = () => unlinkSync(lease);
  process.once('exit', releaseLease);
  const sessionStore = createSessionStore({ dir });
  setSessionStore(sessionStore);
  const { skipped } = await resumeTrackedSessions({ strict: true, botStartTime: Date.now() / 1000 });
  assert.deepEqual(skipped, []);
  const telegram = {
    editMessageText: async (chat, msg, _, text, options) => {
      const rendered = options?.parse_mode === 'Markdown' ? parseTelegramLegacyMarkdown(text) : options?.parse_mode === 'MarkdownV2' ? renderProgressMarkdownV2(text) : { text, entities: options?.entities };
      await appendFile(join(dir, 'edits'), [chat, msg].join('/') + '\n');
      return { text: rendered.text, entities: rendered.entities, message_id: msg, chat: { id: chat }, message_thread_id: 4, reply_to_message: { message_id: msg === 20 ? 19 : msg - 29 } };
    },
  };
  const info = getActiveSessions()[0].sessionInfo;
  const initial = !info.memoryReports;
  if (!initial && info.isolationBackend === 'docker') await checkStop(dir, version === '1.0.0');
  const { instanceState, close, dispatch } = await restoreQueue(dir, telegram, initial);
  // Replay an interrupted tool and its confirmation on opposite sides of the switch.
  const target = 'https://github.com/example/repo/pull/3';
  if (initial) {
    info.resolvedPullRequestUrl = target;
    observeMemory(info, { cgroupMemory: { oomKills: 1 } }, { running: true });
  } else if (version === '2.0.0') {
    assert.ok(info.memoryReports[0].warningUrl);
    const at = new Date().toISOString();
    assert.ok(reconcileToolMemory(info, { attempt: 1, at, memory: { kills: 1, delta: 1, observedAt: info.memoryReports[0].observedAt, confirmedAt: at } }));
    info.memoryToolAttempts = 1;
  } else assert.ok(info.memoryReports[0].startUrl);
  sessionStore.persist(session, info);
  const publish = async ({ body, commentUrl, receipt }) => {
    assert.ok(receipt);
    const url = commentUrl || target + '#issuecomment-' + (initial ? 1 : 2);
    await appendFile(join(dir, 'posts'), JSON.stringify({ url, body, edit: Boolean(commentUrl) }) + '\n');
    return { posted: true, url };
  };
  await monitorSessions({ telegram }, false, { onlySession: session, publish, lookupPullRequestState: async () => null, reportLivePullRequestLink: async () => {} });
  if (!initial && version === '1.0.0') await dispatch();
  await sessionStore.flush();
  let stopping = false;
  const stopBot = async () => {
    stopping = true;
    if (version === '2.0.0') {
      // Complete between monitor owners. The next one must discover the exit.
      if (info.isolationBackend === 'docker') await docker('exec', session, 'touch', '/tmp/release');
      else await writeFile(join(dir, 'release'), '');
      assert.equal((await waitFor('executed')).exitCode, 0);
    }
    await close();
    process.off('exit', releaseLease);
    releaseLease();
  };
  process.once('SIGTERM', () => void stopBot().then(() => process.disconnect()));
  superviseController({ version, sessionStore, getActiveSessions, stopBot, shuttingDown: () => stopping, busy: () => false, getHealth: () => ({ lastPoll: Date.now(), monitoring: true, dispatch: true, active: getActiveSessions().length }), instanceState });
}

// Hold only the disposable launcher's lock. Release it after a competing
// writer retries with a new candidate file, independent of machine speed.
async function contendedLaunch(dir, start) {
  const folder = join(dir, '.start-command');
  await mkdir(folder, { mode: 0o700 });
  const lock = join(folder, 'executions.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now() }), { flag: 'wx' });
  const attempts = new Set();
  const watcher = watch(folder, (event, file) => {
    if (attempts.size < 2 && file?.startsWith('executions.lock.')) {
      attempts.add(file);
      if (attempts.size === 2) unlinkSync(lock);
    }
  });
  try {
    const result = await start();
    assert.ok(result.success, result.error);
    assert.equal(attempts.size, 2, 'Expected a competing execution store writer to retry');
    console.log('Execution store contention cleared before worker handover');
    return true;
  } finally {
    watcher.close();
  }
}

async function run(backend) {
  assert.ok(['screen', 'tmux', 'docker'].includes(backend));
  const containerized = backend === 'docker';
  const external = process.argv[3] === '--client';
  // Only the manager's socket address is fixed in the disposable image.
  const client = external && process.env.HIVE_MIND_STATE_DIR;
  if (external) assert.equal(client, '/tmp/hive-switch-client');
  const dir = await mkdtemp(join(tmpdir(), 'hive-switch-'));
  let linked = false;
  await mkdir(join(dir, 'sock'), { mode: 0o700 });
  Object.assign(process.env, { HIVE_MIND_CLINK: 'off', HOME: dir, SCREENDIR: join(dir, 'sock'), TMUX_TMPDIR: dir, HIVE_MIND_STATE_DIR: dir });
  // Only package staging is simulated. Both releases must pass the
  // supervisor's real configuration preflight before taking ownership.
  const stage = async (parent, version) => {
    const root = join(parent, version);
    await mkdir(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
    await symlink(join(import.meta.dirname, '../src'), join(root, 'src'));
    return root;
  };
  const controller = createController({ dir, base: join(dir, '1.0.0'), deadline: 15000, install: stage, check: async () => {}, launch: file => fork(import.meta.filename, ['owner', dir, file.slice(dir.length + 1).split('/')[0], session], { execArgv: [] }) });
  let workerHome,
    server,
    input,
    launched = false;
  const operate = async (verb, version) => {
    if (!external) return controller.operate(verb, version);
    console.log('Awaiting client ' + verb);
    assert.equal((await input.next()).value, verb);
    return controller.status();
  };
  try {
    await stage(dir, '1.0.0');
    if (containerized) {
      assert.ok(external && process.env.HIVE_HANDOVER_PARENT);
      workerHome = await mkdtemp(join(process.env.HIVE_HANDOVER_PARENT, 'hive-worker-'));
      launched = await contendedLaunch(dir, () => launchDocker(workerHome));
      const heldHome = join(workerHome, 'held');
      await mkdir(heldHome, { mode: 0o700 });
      await holdLaunch(dir, heldHome);
    } else {
      const worker = join(dir, 'worker.sh');
      await writeFile(worker, 'cd "$(dirname "$0")" || exit 1\nfor ((i=0;i<300;i++)); do echo "$$ $i" >>progress; if [[ -f release ]]; then exit 0; fi; sleep 0.1; done; exit 2\n');
      launched = await contendedLaunch(dir, () => executeWithIsolation('bash', [worker], { backend, sessionId: session }));
    }
    assert.ok(launched);
    const row = await waitFor('executing');
    assert.ok(row.uuid);
    const store = createSessionStore({ dir });
    store.persist(session, { sessionId: session, executionUuid: row.uuid, logPath: row.logPath, isolationBackend: backend, chatId: 10, messageId: 20, replyToMessageId: 19, startTime: row.startTime });
    await store.flush();
    await controller.boot();
    if (external) {
      await mkdir(join(dir, 'controller'), { mode: 0o700 });
      server = await serveController(controller, join(dir, 'controller/control.sock'));
      await symlink(dir, client);
      linked = true;
      input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    }
    const before = controller.status();
    assert.equal(before.healthy, true, before.error);
    assert.equal(before.running.active, 1);
    const workerIdentity = containerized && (await identity());
    const progress = async () => (containerized ? await docker('exec', session, 'cat', '/tmp/progress') : await readFile(join(dir, 'progress'), 'utf8')).trim().split('\n').at(-1).split(' ').map(Number);
    const [pid, count] = await progress();
    const after = await operate('apply', '2.0.0');
    assert.equal(after.running.version, '2.0.0');
    assert.equal(after.running.active, 1);
    assert.equal(before.supervisor, after.supervisor);
    assert.notEqual(before.controller, after.controller);
    const [nextPid, next] = await progress();
    assert.equal(nextPid, pid);
    assert.ok(next > count);
    if (containerized) {
      assert.equal(await identity(), workerIdentity);
      console.log('Unchanged Docker worker, PID, start and restarts', workerIdentity, 'progress', count, next);
    }
    assert.equal((await waitFor('executing')).uuid, row.uuid);
    const restoredStatus = await operate('rollback');
    assert.equal(restoredStatus.running.version, '1.0.0');
    assert.equal(restoredStatus.running.active, 0);
    assert.deepEqual(await store.load(), []);
    await controller.shutdown();
    const restored = createSessionStore({ dir });
    assert.deepEqual(await restored.load(), []);
    assert.equal(await readFile(join(dir, 'edits'), 'utf8'), '10/20\n10/30\n10/31\n');
    const posts = (await readFile(join(dir, 'posts'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const created = posts.filter(post => !post.edit);
    assert.equal(created.length, 2);
    assert.match(created[0].body, /Solution Draft Log/);
    assert.match(created[1].body, /AI Work Session Started/);
    assert.ok(created[1].body.includes(created[0].url));
    assert.equal(posts.at(-1).url, created[1].url);
    assert.match(posts.at(-1).body, /completed successfully/);
    console.log(backend + ' worker advanced with queue and recovery receipts intact and completed during rollback with one terminal edit.');
  } finally {
    server?.close();
    const cleanup = async () => {
      if (!containerized) await writeFile(join(dir, 'release'), '');
      await controller.shutdown();
      if (!containerized && launched) await waitFor('executed');
    };
    const removePeer = async name => {
      const remaining = await docker('ps', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$');
      if (remaining) await docker('rm', '-f', remaining);
    };
    const results = await Promise.allSettled([input?.return(), linked && unlink(client), cleanup()]);
    if (containerized) results.push(...(await Promise.allSettled([session, held].map(removePeer))));
    results.push(...(await Promise.allSettled([workerHome && rm(workerHome, { recursive: true, force: true }), rm(dir, { recursive: true, force: true })])));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Handover cleanup failed');
  }
}

if (process.connected && process.argv[2] === 'owner') await owner(process.argv[3], process.argv[4]);
else await run(process.argv[2] || 'screen');
