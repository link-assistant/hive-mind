/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ghPrView, ghIssueView } from '../src/lib/github/index.mjs';
import { validateForkParent } from '../src/lib/github/repositories/repository.mjs';
import { guardForkSession } from '../src/lib/github/repositories/fork-access.mjs';
import { parseForkFullNameFromGhOutput } from '../src/lib/github/repositories/repository-names.mjs';
import { readLogVisibility } from '../src/lib/github/logs/visibility.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';

const reply = result => () => async () => result;
const partial = { captureStatus: { stdout: 'truncated' } };
const target = { owner: 'team', repo: 'demo', prNumber: 3, issueNumber: 3 };
test('PR and issue probes require complete evidence for the requested number', async () => {
  for (const view of [ghIssueView, ghPrView]) {
    const call = result => view({ ...target, run: reply({ code: 0, stdout: '{"number":3}', ...result }) });
    assert.equal((await call({})).data.number, 3);
    for (const invalid of [{ code: null }, { signal: 'SIGTERM' }, partial, { stdout: '{"number":4}' }, { stdout: '{"number":3,"errors":[{}]}' }, { stdout: '[]' }, { stdout: '{' }]) {
      const observed = await call(invalid);
      assert.equal(observed.data, null);
      assert.notEqual(observed.code, 0);
    }
  }
});
test('an incomplete visibility read cannot grant publication', async () => {
  assert.equal(await readLogVisibility(reply({ code: 0, stdout: 'public', ...partial }), 'team', 'demo'), null);
});
test('an unreadable fork can never authorize replacement, even with syntactically valid output', async () => {
  const check = result => validateForkParent('me/demo', 'team/demo', reply({ code: 0, stdout: '{"name":"me/demo","fork":true,"parent":"team/demo"}', ...result }));
  assert.equal((await check({})).isValid, true);
  assert.equal((await check({ stdout: '{"name":"Me/Demo","fork":true,"parent":"Team/Demo"}' })).isValid, true);
  for (const invalid of [{ stdout: '{"name":"redirect/demo","fork":false,"parent":null}' }, partial, { code: 1, stderr: 'HTTP 403' }, { signal: 'SIGTERM' }, { stdout: '{}' }, { stdout: '{"fork":true}' }, { stdout: '{"fork":false,"error":"denied"}' }]) {
    const observed = await check(invalid);
    assert.equal(observed.isValid, false);
    assert.equal(observed.unverified, true);
  }
  assert.ok(!(await check({ stdout: '{"name":"me/demo","fork":false,"parent":null}' })).unverified);
});
test('unverified head identity stops before a fork session even when edits are allowed', async () => {
  const base = { headRepositoryOwner: { login: 'team' }, headRepository: { name: 'demo' }, maintainerCanModify: true };
  for (const data of [
    { ...base, headRepository: null },
    { ...base, headRepository: {} },
    { ...base, headRepositoryOwner: { login: '../other' } },
    { ...base, isCrossRepository: true, author: { login: 'other' }, headRepositoryOwner: null },
    { ...base, errors: ['denied'] },
  ]) {
    const exits = [];
    const allowed = await guardForkSession({ ...target, argv: {}, data, log: async () => {}, safeExit: async code => exits.push(code), reportStop: async () => {}, $: async () => ({ code: 0, stdout: 'other' }) });
    assert.equal(allowed, false);
    assert.deepEqual(exits, [1]);
  }
});
test('fork output ignores deep links and ambiguous project identities on every provider', () => {
  for (const token of ['https://github.com/user/repo/pull/7', 'https://user@github.com/foo/bar', 'https://github.com/me/../foo/bar', 'me/..', 'me/a already exists\nme/b already exists', 'https://github.com/a/b https://github.com/c/d']) assert.equal(parseForkFullNameFromGhOutput(token), null, token);
  for (const [provider, hostname] of [
    ['gitlab', 'gitlab.com'],
    ['bitbucket', 'bitbucket.org'],
  ])
    withTarget({ provider }, () => {
      const url = 'https://' + hostname + '/org/project';
      assert.equal(parseForkFullNameFromGhOutput(url + ' ' + url + '2'), null);
      assert.equal(parseForkFullNameFromGhOutput(url + ' ' + url), 'org/project');
    });
});

test('a truncated successful transfer cannot confirm a repository operation', async () => {
  const { checkSetupTransfer } = await import('../src/lib/runtime/errors/repository-setup-failure.mjs');
  for (const failure of [partial, { signal: 'SIGTERM' }, { code: null }]) assert.throws(() => checkSetupTransfer({ code: 0, ...failure }, 'fork owner lookup'), /Incomplete/);
});
