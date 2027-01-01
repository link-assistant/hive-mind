// Run with the path of a disposable 2.63.3 checkout. No real Docker calls.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createSessionStore } from '../../src/lib/sessions/store.mjs';
import { resumeGeneration } from '../../src/recovery/manager-resume.mjs';

const root = resolve(process.argv[2]);
assert.equal(JSON.parse(await readFile(join(root, 'package.json'))).version, '2.63.3');
const legacy = await import(pathToFileURL(join(root, 'src/lib/sessions/store.mjs')));
const dir = await mkdtemp(join(tmpdir(), 'cold-upgrade-'));
const stage = join(dir, 'candidate');
const backup = join(dir, 'backup');
const time = n => new Date(n * 1000).toISOString();
try {
  const name = randomUUID(),
    execution = randomUUID(),
    containerId = 'a'.repeat(64);
  const info = { sessionId: name, executionUuid: execution, dockerContainerName: name, startTime: time(1), command: 'solve', tool: 'codex', url: 'https://github.com/example/example/issues/1', chatId: 1, messageThreadId: 2, messageId: 3, isolationBackend: 'docker', retainedForResume: true, args: ['--working-directory', '/work'], observedContainerId: containerId };
  const old = legacy.createSessionStore({ dir: backup });
  await old.persist(name, info, { confirm: true });
  await old.flush();
  const launcher = { uuid: execution, command: 'solve --working-directory /work', options: { isolated: 'docker', isolationMode: 'detached', sessionName: name, containerId }, status: 'executed', startTime: time(2), endTime: time(6), exitCode: 137 };
  await writeFile(join(backup, 'executions.lino'), JSON.stringify([launcher]));
  await cp(backup, stage, { recursive: true });
  process.env.HIVE_MIND_STATE_DIR = process.env.START_APP_FOLDER = stage;
  const store = createSessionStore({ dir: stage });
  const [entry] = await store.load({ strict: true });
  assert.equal(entry.sessionInfo.observedContainerId, undefined);
  for (const [key, value] of Object.entries(legacy.serializeSessionInfo(info))) assert.deepEqual(JSON.parse(JSON.stringify(entry.sessionInfo[key])), value, key);
  const probe = async () => ({ execution, containerId, name, session: name, started: time(3), finished: time(5), exitCode: 137, state: 'exited' });
  const options = { probe, now: () => 7000 };
  const request = { execution, manager: true };
  assert.equal((await resumeGeneration({ ...request, preview: true }, assert.fail, options)).legacy, true);
  let sends = 0;
  await assert.rejects(
    resumeGeneration(
      request,
      async () => {
        sends++;
        throw new Error('lost reply');
      },
      options
    ),
    /lost reply/
  );
  const preserved = await readFile(old.eventsPath);
  const rollback = join(dir, 'rollback');
  await cp(backup, rollback, { recursive: true });
  const prior = legacy.createSessionStore({ dir: rollback });
  const [active] = await prior.load();
  await prior.persist(name, active.sessionInfo, { confirm: true });
  await prior.flush();
  assert.deepEqual(await readFile(old.eventsPath), preserved);
  assert.deepEqual(await readFile(store.eventsPath), preserved);
  assert.deepEqual(await readFile(old.snapshotPath), await readFile(store.snapshotPath));
  await assert.rejects(
    resumeGeneration(
      request,
      () => {
        sends++;
      },
      options
    ),
    /already requested/
  );
  assert.equal(sends, 1);
  console.log('2.63.3 snapshot and event preserved. One dispatch across lost reply, isolated rollback and second upgrade.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
