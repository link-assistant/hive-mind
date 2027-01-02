// Pass disposable 2.63.3 and published 2.67.0 source roots (src, locales,
// package.json and installed dependencies). No provider or daemon traffic.
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';

const [old, published] = process.argv.slice(2).map(p => resolve(p));
const candidate = resolve(import.meta.dirname, '..');
const dir = await mkdtemp(join(tmpdir(), 'handover-'));
const load = (root, file) => import(pathToFileURL(join(root, 'src/lib', file + '.mjs')));
const version = async root => JSON.parse(await readFile(join(root, 'package.json'))).version;
const state = 'telegram/state/instance-state';
const sessions = 'sessions/store';
const initial = join(dir, '2.63.3');
const work = join(dir, 'workspace');
const git = async (...args) => (await promisify(execFile)('git', args, { cwd: work })).stdout;
const messageInfo = { chatId: 12, messageThreadId: 34, messageId: 56 };
const base = { url: 'https://github.com/test/project/issues/5', args: ['--working-directory', work, '--tool', 'codex'], command: 'solve', tool: 'codex', requesterUserId: 78 };
try {
  process.env.HOME = dir;
  process.env.HIVE_MIND_STATE_DIR = initial;
  assert.equal(await version(old), '2.63.3');
  assert.equal(await version(published), '2.67.0');
  const { SolveQueue } = await load(candidate, 'telegram/solve/queue');
  await mkdir(work);
  await git('init', '-q');
  await writeFile(join(work, 'local'), 'staged');
  await git('add', 'local');
  await writeFile(join(work, 'local'), 'edited');
  const dirty = await git('status', '--porcelain');
  assert.match(dirty, /AM local/);
  const legacy = await load(old, sessions);
  const source = legacy.createSessionStore({ dir: initial });
  const expected = new Map();
  for (const flags of [{}, { paused: true, pausedAt: new Date().toISOString(), pausedBy: 'manual' }, { retainedForResume: true }, { killRecoveryAttempts: 1, recoveryLifecycle: { kind: 'container', startedAt: new Date().toISOString() } }]) {
    const id = randomUUID();
    const info = { ...base, ...messageInfo, messageId: 10 + expected.size, sessionId: id, startTime: new Date(), dockerContainerName: id, executionUuid: randomUUID(), isolationBackend: 'docker', ...flags };
    expected.set(id, legacy.serializeSessionInfo(info));
    await source.persist(id, info, { confirm: true });
  }
  await source.flush();
  const queueId = randomUUID();
  const tasks = { [queueId]: (await load(old, state)).queueItemToTask({ ...base, messageInfo, perCommandIsolation: 'docker', status: 'queued' }) };
  await writeFile(join(initial, 'queue.json'), JSON.stringify(tasks));
  const original = await readFile(source.snapshotPath);
  const events = await readFile(source.eventsPath);
  for (const path of ['auth.json', 'transcript.jsonl']) await writeFile(join(initial, path), randomUUID(), { mode: 0o600 });
  let prior = initial;
  for (const [name, root] of [
    ['published', published],
    ['rollback', old],
    ['candidate', candidate],
    ['second-rollback', old],
  ]) {
    const target = join(dir, name);
    await cp(root === old ? initial : prior, target, { recursive: true });
    process.env.HIVE_MIND_STATE_DIR = target;
    const store = (await load(root, sessions)).createSessionStore({ dir: target });
    const { withStateLock } = await load(root, 'runtime/state-lock');
    await withStateLock(
      'controller',
      async () => {
        await assert.rejects(withStateLock('controller', assert.fail, { timeoutMs: 0, mode: 'pid' }), /waiting for/);
        const restored = await store.load({ strict: true });
        assert.equal(restored.length, expected.size);
        for (const { sessionName, sessionInfo } of restored) {
          assert.deepEqual(legacy.serializeSessionInfo(sessionInfo), expected.get(sessionName));
          await store.persist(sessionName, sessionInfo, { confirm: true });
        }
        await store.flush();
        const queue = new SolveQueue({ autoStart: false });
        try {
          const restore = () => readFile(join(target, 'queue.json')).then(bytes => load(root, state).then(api => api.restoreQueuedTasks({ tasks: JSON.parse(bytes), queue, strict: true })));
          const {
            restored: [item],
          } = await restore();
          assert.equal(item.id, queueId);
          assert.deepEqual(item.messageInfo, messageInfo);
          assert.deepEqual(item.args, base.args);
          assert.equal(item.requesterUserId, base.requesterUserId);
          assert.equal((await restore()).restored.length, 0);
        } finally {
          queue.stop();
        }
      },
      { mode: 'pid' }
    );
    for (const path of ['auth.json', 'transcript.jsonl']) assert.deepEqual(await readFile(join(target, path)), await readFile(join(initial, path)));
    assert.equal(await git('status', '--porcelain'), dirty);
    assert.deepEqual(await readFile(source.snapshotPath), original);
    assert.deepEqual(await readFile(source.eventsPath), events);
    prior = target;
    console.log(name, 'preserved active, paused, retained, recovering and queued tasks, original messages and workspace');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
