/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAutoForkOption } from '../src/lib/github/repositories/fork-detection.mjs';
import { emitForkAwareDiagnostic } from '../src/lib/github/pulls/auto-pr-fork-diagnostic.mjs';
import { reportWorkflowPushRejection } from '../src/lib/github/ci/workflow-push-rejection.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
const partial = { captureStatus: { stdout: 'truncated' } };
const args = { owner: 'team', repo: 'demo', prNumber: 92 };
test('the workspace retention fallback is never evidence that auto-fork is public', async () => {
  const env = process.env.GH_TOKEN;
  try {
    process.env.GH_TOKEN = 'fixture';
    for (const [response, visibility, expected] of [
      [{ code: 1 }, null, 'stop'],
      [{ code: 0, stdout: '{"push":false}' }, null, 'stop'],
      [{ code: 0, stdout: '{"push":false}' }, 'public', 'fork'],
      [{ code: 0, stdout: '{"push":true}' }, null, 'direct'],
      [{ code: 0, stdout: '{bad' }, 'private', 'stop'],
      [{ code: 0, stdout: '{"error":"bad","push":true}' }, 'private', 'stop'],
    ]) {
      const argv = { autoFork: true };
      const exits = [];
      await handleAutoForkOption({ ...args, argv, log: async () => {}, safeExit: async code => exits.push(code), run: () => async () => response, detectRepositoryVisibility: async () => ({ isPublic: visibility !== 'private', visibility }) });
      assert.equal(exits.length ? 'stop' : argv.fork ? 'fork' : 'direct', expected);
    }
  } finally {
    if (env === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = env;
  }
});
test('fork diagnostics never disclose remote credentials, raw errors or unquoted branch arguments', async () => {
  const remote = new URL('https://github.com/me/demo');
  remote.username = 'user';
  remote.password = 'private';
  const stdout = `origin\t${remote.href} (fetch)\nupstream\thttps://github.com/team/demo?private (fetch)`;
  for (const result of [{ code: 0, stdout }, { code: 0, stdout, ...partial }, new Error('private')]) {
    const logs = [];
    const calls = [];
    await emitForkAwareDiagnostic({
      ...args,
      errorMessage: 'No commits between',
      branchName: 'update;echo',
      defaultBranch: 'main',
      log: async line => logs.push(line),
      reportError: error => logs.push(error.message),
      $: options => async () => {
        calls.push(options);
        if (result instanceof Error) throw result;
        return result;
      },
    });
    assert.doesNotMatch(logs.join('\n'), /private|--head update;echo/);
    assert.ok(calls[0].signal instanceof AbortSignal);
    if (result.captureStatus || result instanceof Error) assert.doesNotMatch(logs.join('\n'), /no .*upstream|gh pr create/);
    else assert.match(logs.join('\n'), /--head 'update;echo'/);
  }
});
test('a partial file listing cannot suppress a workflow warning or establish failed delivery', async () => {
  const logText = 'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission';
  const logs = [];
  let writes = 0;
  const $ = () => async strings => {
    if (strings.join('').includes('/files')) return { code: 0, stdout: '.github/workflows/ci.yml', ...partial };
    writes++;
    throw new Error('private');
  };
  const options = { ...args, logText, $, log: async line => logs.push(line) };
  const warning = await reportWorkflowPushRejection(options);
  assert.equal(warning?.workflow, '.github/workflows/ci.yml');
  assert.match(logs.join('\n'), /unverified/i);
  assert.doesNotMatch(logs.join('\n'), /private/);
  assert.equal(writes, 0);
  for (const provider of ['gitlab', 'bitbucket']) assert.equal(await withTarget({ provider }, () => reportWorkflowPushRejection(options)), null);
});
