// Local integration replay. Requires start-command and Screen (or tmux).
// Polling, Telegram edits and package staging are simulated. The worker,
// supervisor, session store, checkpoint, monitor and process changes are real.
import process from 'node:process';
import console from 'node:console';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, appendFile, unlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createController } from '../src/hive-manager/maintenance/controller.mjs';
import { superviseController } from '../src/lib/telegram/state/handover.mjs';
import { createSessionStore } from '../src/lib/sessions/store.mjs';
import { getActiveSessions, monitorSessions, resumeTrackedSessions, setSessionStore } from '../src/lib/sessions/monitor/index.mjs';
import { executeWithIsolation, querySessionStatus } from '../src/lib/docker/isolation/index.mjs';

const session = process.connected ? process.argv[5] : 'handover-' + process.pid;
const waitFor = async state => {
  for (let i = 0; i < 50; i++) {
    const row = await querySessionStatus(session);
    if (row.status === state) return row;
    await delay(100);
  }
  throw new Error('Worker never reached ' + state);
};

async function owner(dir, version) {
  const lease = join(dir, 'poll');
  await writeFile(lease, String(process.pid), { flag: 'wx' });
  const sessionStore = createSessionStore({ dir });
  setSessionStore(sessionStore);
  const { skipped } = await resumeTrackedSessions({ strict: true });
  assert.deepEqual(skipped, []);
  const telegram = { editMessageText: async (chat, msg) => appendFile(join(dir, 'edits'), [chat, msg].join('/') + '\n') };
  await monitorSessions({ telegram }, false, { onlySession: session });
  await sessionStore.flush();
  let stopping = false;
  const stopBot = async () => {
    stopping = true;
    if (version === '2.0.0') {
      // Complete between monitor owners. The next one must discover the exit.
      await writeFile(join(dir, 'release'), '');
      assert.equal((await waitFor('executed')).exitCode, 0);
    }
    await unlink(lease);
  };
  process.once('SIGTERM', () => void stopBot().then(() => process.disconnect()));
  superviseController({ version, sessionStore, getActiveSessions, stopBot, shuttingDown: () => stopping, busy: () => false, getHealth: () => ({ lastPoll: Date.now(), monitoring: true, dispatch: true, active: getActiveSessions().length }), instanceState: { tick: async () => ({ state: {} }), checkpointCurrent: () => true } });
}

async function run(backend) {
  assert.ok(['screen', 'tmux'].includes(backend));
  const dir = await mkdtemp(join(tmpdir(), 'hive-switch-'));
  await mkdir(join(dir, 'sock'), { mode: 0o700 });
  Object.assign(process.env, { HOME: dir, SCREENDIR: join(dir, 'sock'), TMUX_TMPDIR: dir, HIVE_MIND_STATE_DIR: dir });
  const controller = createController({ dir, base: dir, deadline: 15000, install: async (_, v) => v, check: async () => {}, launch: file => fork(import.meta.filename, ['owner', dir, file.startsWith(dir) ? '1.0.0' : file.split('/')[0], session], { execArgv: [] }) });
  let launched = false;
  try {
    await writeFile(join(dir, 'package.json'), '{"version":"1.0.0"}');
    const worker = join(dir, 'worker.sh');
    await writeFile(worker, 'cd "$(dirname "$0")" || exit 1\nfor ((i=0;i<300;i++)); do echo "$$ $i" >>progress; if [[ -f release ]]; then exit 0; fi; sleep 0.1; done; exit 2\n');
    launched = (await executeWithIsolation('bash', [worker], { backend, sessionId: session })).success;
    assert.ok(launched);
    const row = await waitFor('executing');
    assert.ok(row.uuid);
    const store = createSessionStore({ dir });
    store.persist(session, { sessionId: session, executionUuid: row.uuid, logPath: row.logPath, isolationBackend: backend, chatId: 10, messageId: 20, startTime: row.startTime });
    await store.flush();
    await controller.boot();
    const before = controller.status();
    assert.equal(before.running.active, 1);
    const progress = async () => (await readFile(join(dir, 'progress'), 'utf8')).trim().split('\n').at(-1).split(' ').map(Number);
    const [pid, count] = await progress();
    const after = await controller.operate('apply', '2.0.0');
    assert.equal(after.running.active, 1);
    assert.equal(before.supervisor, after.supervisor);
    assert.notEqual(before.controller, after.controller);
    const [nextPid, next] = await progress();
    assert.equal(nextPid, pid);
    assert.ok(next > count);
    assert.equal((await waitFor('executing')).uuid, row.uuid);
    assert.equal((await controller.operate('rollback')).running.active, 0);
    assert.deepEqual(await store.load(), []);
    await controller.shutdown();
    const restored = createSessionStore({ dir });
    assert.deepEqual(await restored.load(), []);
    assert.equal(await readFile(join(dir, 'edits'), 'utf8'), '10/20\n');
    console.log(backend + ' worker advanced across handover and completed during rollback with one terminal edit.');
  } finally {
    await writeFile(join(dir, 'release'), '');
    await controller.shutdown();
    if (launched) await waitFor('executed');
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.connected && process.argv[2] === 'owner') await owner(process.argv[3], process.argv[4]);
else await run(process.argv[2] || 'screen');
