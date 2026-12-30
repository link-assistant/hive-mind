/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, symlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openRunChanges, saveRunChanges } from '../src/recovery/run-changes.mjs';

const original = { head: 'a'.repeat(40), status: 'b'.repeat(64), upstream: null, wasReady: false, startedAt: new Date().toISOString() };
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'run-evidence-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return { owner: 'org', repo: 'project', prNumber: 1, env: { HIVE_MIND_SOLVE_LOCKS: root, HIVE_MIND_PARENT_SESSION_ID: 'first' } };
}

test('a productive parent survives a new process and an interrupted child', async t => {
  const options = await setup(t);
  const parent = await openRunChanges(options);
  parent.state = { original, active: false, evidence: 'commit' };
  await saveRunChanges(parent, assert.fail);
  options.env.HIVE_MIND_SOLVE_RUN = parent.id;
  options.env.HIVE_MIND_PARENT_SESSION_ID = 'second';
  const child = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '-e',
    `
 import { openRunChanges, saveRunChanges } from './src/recovery/run-changes.mjs';
 const run=await openRunChanges(JSON.parse(process.argv[1]));
 console.log(JSON.stringify(run.state));
 run.state.active=true;
 await saveRunChanges(run,()=>{process.exitCode=1});
 `,
    JSON.stringify(options),
  ]);
  const saved = JSON.parse(child.stdout);
  assert.equal(saved.evidence, 'commit');
  assert.equal(saved.unknown, undefined);
  const recovered = await openRunChanges(options);
  assert.equal(recovered.state.unknown, true);
  assert.equal(recovered.state.evidence, 'commit');
});

for (const kind of ['symlink', 'invalid cause', 'context override', 'oversized', 'legacy'])
  test('run evidence ' + kind, async t => {
    const options = await setup(t);
    const { file } = await openRunChanges(options);
    const saved = { version: 1, original: { ...original }, active: false, evidence: 'commit' };
    if (kind === 'context override') saved.original.prNumber = 2;
    if (kind === 'invalid cause') saved.evidence = 'unknown';
    if (kind === 'symlink') await symlink(file + '.external', file);
    await writeFile(kind === 'symlink' ? file + '.external' : file, JSON.stringify(saved) + (kind === 'oversized' ? ' '.repeat(16384) : ''));
    const { state } = await openRunChanges(options);
    if (kind === 'legacy') assert.deepEqual(state, saved);
    else assert.deepEqual(state, { unknown: true });
  });
