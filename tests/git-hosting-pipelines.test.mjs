// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { getProvider } from '../src/lib/git-hosting/index.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { checkWorkflowsHavePRTriggers } from '../src/lib/github/merge/ci-signals.mjs';
import { dispatch } from '../src/lib/git-hosting/commands.mjs';
import { getActiveWorkflows, getLatestRunsForWorkflows } from '../src/lib/github/fix/github.mjs';

const response = data => new globalThis.Response(JSON.stringify(data));
const project = { fullName: 'team/project' };
const endpoint = 'repos/team/project/actions/';
const uuid = '{a1111aaa-1111-2222-3333-a1111aaa1111}';
const target = { type: 'pipeline_ref_target', ref_type: 'branch', ref_name: 'main', commit: { hash: 'abc123' }, selector: { type: 'branches', pattern: 'main' } };
const call = (provider, suffix) => dispatch(provider, ['api', endpoint + 'runs/' + suffix, '-X', 'POST']);
const client = (name, fetch) => getProvider(name, { apiOnly: true, env: {}, fetch });

for (const name of ['gitlab', 'bitbucket']) {
  const gl = name === 'gitlab';
  const id = gl ? '23' : uuid;
  const root = gl ? '/api/v4/projects/team%2Fproject' : '/2.0/repositories/team/project';
  const path = root + '/pipelines/' + encodeURIComponent(id);

  test(name + ' cancels and retries the selected pipeline without reporting a list as a write', async () => {
    const writes = [];
    const p = client(name, async (url, opts) => {
      const route = new URL(url).pathname;
      if (opts.method === 'POST') {
        writes.push([route, opts.body && JSON.parse(opts.body)]);
        return response({ id, status: 'pending' });
      }
      assert.equal(route, path);
      return response({ uuid, target: { ...target, commit: { ...target.commit, links: {} } } });
    });
    await call(p, id + '/cancel');
    await call(p, id + '/rerun');
    assert.deepEqual(writes, [[path + (gl ? '/cancel' : '/stopPipeline'), undefined], gl ? [path + '/retry', undefined] : [root + '/pipelines', { target }]]);
    if (gl) {
      await call(p, id + '/rerun-failed-jobs');
      assert.equal(writes.at(-1)[0], path + '/retry');
    } else await assert.rejects(call(p, id + '/rerun-failed-jobs'), /failed jobs/i);
    await assert.rejects(call(p, id + '/unexpected'), /Unsupported/);
    assert.equal(writes.length, gl ? 3 : 2);
  });

  test(name + ' exposes the configured pipeline and its latest branch result to fix', async () => {
    let enabled = true;
    const p = client(name, async url => {
      const route = new URL(url).pathname;
      if (route === root) return response({ builds_access_level: enabled ? 'enabled' : 'disabled', ci_config_path: 'build.yml', default_branch: 'main' });
      if (route.endsWith('/pipelines_config')) return response({ enabled });
      if (route.endsWith('/repository/files/build.yml')) return response({ content: 'e30=' });
      assert.equal(route, root + '/pipelines');
      return response(gl ? [{ id, ref: 'main', sha: 'abc123', status: 'failed' }] : { values: [{ uuid, target, state: { result: { name: 'FAILED' } } }] });
    });
    const run = async (_, args) => ({ code: 0, stdout: await dispatch(p, args) });
    const warn = msg => assert.fail(msg);
    const workflows = await getActiveWorkflows(project, run, warn);
    assert.equal(workflows[0].path, gl ? 'build.yml' : 'bitbucket-pipelines.yml');
    const [latest] = await getLatestRunsForWorkflows(project, 'main', workflows, run, warn);
    assert.equal(latest.workflow_id, workflows[0].id);
    assert.equal(latest.conclusion, 'failure');
    assert.equal(latest.head_sha, 'abc123');
    enabled = false;
    assert.deepEqual(await getActiveWorkflows(project, run, warn), []);
  });
}

test('Bitbucket never retries an unpinned target or replaces a PR pipeline with a branch build', async () => {
  const pr = { type: 'pipeline_pullrequest_target', source: 'topic', destination: 'main', commit: { hash: 'head' }, destination_commit: { hash: 'base' }, pullrequest: { id: 8 }, selector: { type: 'pull-requests', pattern: '**' } };
  let input = { ...target, commit: null };
  const writes = [];
  const p = client('bitbucket', async (url, opts) => {
    if (opts.method === 'POST') writes.push(JSON.parse(opts.body));
    return response({ uuid, target: input });
  });
  await assert.rejects(call(p, uuid + '/rerun'), /commit/);
  input = pr;
  await call(p, uuid + '/rerun');
  assert.deepEqual(writes, [{ target: pr }]);
});

test('merge waits for configured Bitbucket pipelines and treats unavailable configuration as unknown', async t => {
  let reply = { enabled: true };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://api.bitbucket.org/2.0/repositories/team/project/pipelines_config');
    return response(reply);
  });
  const check = () => withTarget('https://bitbucket.org/team/project', () => checkWorkflowsHavePRTriggers('team', 'project'));
  assert.deepEqual((await check()).workflows, [{ name: 'Bitbucket CI', triggers: ['pipeline'] }]);
  reply = { enabled: false };
  assert.equal((await check()).hasWorkflowFiles, false);
  reply = {};
  assert.equal((await check()).lookupFailed, true);
});
