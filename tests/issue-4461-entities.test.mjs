/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGitHubEntityExistence, checkBaseBranchExists } from '../src/lib/github/entity-validation.mjs';

const target = { provider: 'github', owner: 'o', repo: 'r', number: 404 };
const fail = stderr => ({ code: 1, stderr, output: stderr });
const retry = async (_, { label }) => ({ code: 0, stdout: label.startsWith('check user') ? 'o' : 'o/r' });
const check = (type, result) => validateGitHubEntityExistence({ ...target, type }, { retry, issueView: async () => result, prView: async () => result });

test('transport and auth failures never establish absence, even for number 404', async () => {
  for (const type of ['issue', 'pull']) {
    for (const [message, cause] of [
      ['Could not resolve host: private-host', 'connect'],
      ['GET /issues/404: HTTP 503', 'service'],
      ['gh: command not found', 'unknown'],
      ['permission denied /issues/404 (HTTP 403)', 'permission'],
      ['secondary rate limit (HTTP 403)', 'throttled'],
    ]) {
      const result = await check(type, fail(message));
      assert.deepEqual(result, { valid: true, indeterminate: true, failures: [{ level: type, cause }] });
    }
  }
});

test('access uncertainty and deleted issues are distinct and omit private diagnostics', async () => {
  for (const message of ['gh: Not Found (HTTP 404)', 'GraphQL: Could not resolve to an Issue with the number of 404.']) {
    const result = await check('issue', fail(message));
    assert.equal(result.valid, false);
    assert.equal(result.cause, 'inaccessible');
    assert.doesNotMatch(result.error, /does not exist/);
  }
  const result = await check('issue', fail('private-response (HTTP 410)'));
  assert.equal(result.valid, false);
  assert.equal(result.cause, 'gone');
  assert.doesNotMatch(result.error, /private-response|Did you mean/);
});

test('truncated or mismatched data cannot establish a successful read or an alternate target', async () => {
  for (const response of [
    { code: 0, stdout: '{"title":"HTTP 404"', output: '{"title":"HTTP 404"' },
    { code: 0, data: { number: 400, title: 'other' } },
  ]) {
    assert.equal((await check('issue', response)).indeterminate, true);
  }
  const pull = issueNumber => validateGitHubEntityExistence({ ...target, type: 'pull' }, { retry, prView: async () => fail('GraphQL: Could not resolve to a PullRequest with the number of 404.'), issueView: async () => ({ code: 0, data: { number: issueNumber, title: 'example' } }) });
  assert.match((await pull(404)).error, /Did you mean/);
  assert.doesNotMatch((await pull(403)).error, /Did you mean/);
  assert.deepEqual(await check('issue', { code: 0, data: { number: 404, title: 'HTTP 410' } }), { valid: true });
});

test('branch, owner and repository probes distinguish missing access from transient errors', async () => {
  const denied = async () => fail('GET /repos/o404/r/branches/v404 (HTTP 503)');
  assert.equal((await checkBaseBranchExists({ ...target, baseBranch: 'v404' }, { retry: denied })).indeterminate, true);
  const result = await validateGitHubEntityExistence({ ...target, number: null }, { retry: denied });
  assert.equal(result.valid, true);
  assert.deepEqual(
    result.failures.map(entry => entry.level),
    ['user', 'repo']
  );
});

test('optional branch suggestions yield between batches and retain the explicit fallback command', async () => {
  const lookup = stdout =>
    validateGitHubEntityExistence(
      { ...target, baseBranch: 'mian' },
      {
        retry: async (run, opts) => {
          if (opts.label.startsWith('list branches')) return { code: 0, stdout };
          if (opts.label.startsWith('check branch')) return fail('gh: Not Found (HTTP 404)');
          return retry(run, opts);
        },
      }
    );
  assert.match((await lookup('main\n')).error, /Did you mean 'main'/);
  let ticked = false;
  setImmediate(() => {
    ticked = true;
  });
  const large = await lookup('unused\n'.repeat(2100) + 'main\n');
  assert.equal(ticked, true);
  assert.match(large.error, /Did you mean 'main'/);
  assert.match(large.error, /branches --paginate/);
});

test('non-GitHub admission reports the failing scope without forwarding private error content', async () => {
  for (const provider of ['gitlab', 'bitbucket']) {
    const getService = () => ({
      getProviderInfo: () => ({ displayName: provider }),
      getRepository: async () => ({}),
      getEntity: async () => {
        throw Object.assign(new Error('private-token'), { status: 403 });
      },
    });
    const result = await validateGitHubEntityExistence({ ...target, type: 'issue', provider }, { getService });
    assert.equal(result.level, 'issue');
    assert.equal(result.valid, false);
    assert.equal(result.cause, 'permission');
    assert.doesNotMatch(result.error, /private-token/);
  }
});
