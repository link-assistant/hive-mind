// node experiments/issue-4461/start-watchers.mjs PATH_TO_UNPACKED_START_COMMAND
// Exercise the published planner and resume-all loop without starting Docker.
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { reconcileWatchers } from '../../src/lib/docker/isolation/resume-watchers.mjs';

const load = name => import(pathToFileURL(resolve(process.argv[2], 'src/lib', name + '.js')));
const { resumeAllExecutions } = await load('execution-resume-all');
const { buildResumePlan } = await load('execution-resume');
const since = '2026-12-30T00:00:00Z';
const records = ['retained', 'paused', 'stopped', 'new', 'failed'].map(uuid => ({
  uuid,
  logPath: '/logs/' + uuid,
  attempt: { number: 2, startedAt: since },
  options: { sessionName: uuid, isolated: 'docker', isolationMode: 'detached' },
}));
const followers = new Map(records.slice(0, 3).map(record => [record.uuid, [{ timestamps: true, since, capture: { since, number: '2', logPath: record.logPath } }]]));
// Unmodified launcher control. The injected spawn reports no process.
let attempts = 0;
for (let i = 0; i < 2; i++) {
  const result = resumeAllExecutions(
    { getExecuting: () => [records[0]] },
    {
      outputFormat: 'json',
      probe: () => ({ backend: 'docker', state: 'running', alive: true, sessionName: 'retained' }),
      startWatcher: () => {
        attempts++;
        return false;
      },
    }
  );
  assert.equal(JSON.parse(result.output).executions[0].action, 'reattached');
}
assert.equal(attempts, 2);
console.log('Stock control reported reattached twice despite both spawns returning false.');
const saved = [];
const spawned = [];
const summary = reconcileWatchers(
  { getExecuting: () => records, save: r => saved.push(r.uuid) },
  followers,
  (store, deps) =>
    resumeAllExecutions(store, {
      ...deps,
      probe: ({ uuid }) => ({ sessionName: uuid, backend: 'docker', state: ['stopped', 'paused'].includes(uuid) ? uuid : 'running', alive: uuid !== 'stopped' }),
      reconcile: r => ({ ...r, status: 'executed', exitCode: 0 }),
    }),
  name => {
    spawned.push(name);
    return name === 'new';
  }
);
assert.deepEqual(
  summary.executions.map(e => e.action),
  ['running', 'paused', 'reconciled', 'reattached', 'unknown']
);
assert.deepEqual(saved, ['stopped']);
assert.deepEqual(spawned, ['new', 'failed']);
const shim = fileURLToPath(new URL('../../src/docker-retained-resume/docker', import.meta.url));
const env = { ...process.env, HIVE_MIND_RESUME_ORIGINAL_PATH: process.env.PATH, HIVE_MIND_RESUME_DOCKER_BIN: '/bin/echo', HIVE_MIND_RESUME_IMAGE: 'start-command-resume/stopped', HIVE_MIND_RESUME_UUID: 'stopped', HIVE_MIND_RESUME_SOURCE: 'stopped' };
const plan = buildResumePlan(records[2], 'echo test', { state: 'stopped' });
assert.equal(plan.mode, 'docker-snapshot');
const args = plan.steps.find(step => step.args[0] === 'run').args;
const { stdout } = await promisify(execFile)(shim, args, { env });
assert.equal(stdout.trim(), args.join(' '));
console.log('Passed resume-all with five simulated Docker states and the published Docker snapshot argv.');
