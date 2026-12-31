/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapRunnerWithTransientRetry } from '../src/lib/github/operation-retry.mjs';
import { createTaskIssue, createOrReuseTaskIssue, findRecentlyCreatedIssue, refreshTaskIssue } from '../src/lib/github/task/issue-creation.mjs';

const ok = value => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
const repository = { fullName: 'group/project', url: 'https://github.com/group/project' };
const input = { repository, title: 'Title', body: 'Details' };
const url = repository.url + '/issues/7';
const existing = { number: 7, url };
const row = { number: 7, html_url: url, state: 'open', title: input.title, body: input.body, created_at: new Date().toISOString() };

for (const [provider, host, slug, suffix] of [
  ['github', 'github.com', 'group/project', '/issues/7'],
  ['gitlab', 'gitlab.com', 'group/sub/project', '/-/issues/7'],
  ['bitbucket', 'bitbucket.org', 'group/project', '/issues/7'],
]) {
  test(provider + ' routes the non-retrying issue write to the selected repository', async () => {
    const repo = { fullName: slug, url: 'https://' + host + '/' + slug };
    const calls = [];
    const run = wrapRunnerWithTransientRetry(async (command, args) => {
      calls.push([command, ...args]);
      return ok(repo.url + suffix);
    });
    const result = await createTaskIssue({ ...input, repository: repo, run });
    assert.equal(result.url, repo.url + suffix);
    assert.equal(calls.length, 1);
    const [command, ...args] = calls[0];
    if (provider === 'github') assert.equal(command, 'gh');
    else {
      assert.equal(command, process.execPath);
      assert.match(args[0], /adapter\.mjs$/);
      assert.deepEqual(args.slice(1, 5), [provider, slug, 'issue', 'create']);
    }
  });
}
test('GitHub without gh uses its API adapter exactly once on an absent executable', async () => {
  const calls = [];
  const run = wrapRunnerWithTransientRetry(async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return ok(url);
  });
  assert.equal((await createTaskIssue({ ...input, run })).url, url);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][2], 'github');
});
test('a mismatched or ambiguous successful create cannot direct follow-up work', async () => {
  for (const value of [url.replace('group', 'other'), url.replace('github.com', 'bitbucket.org'), url + '\n' + url.replace('/7', '/8'), url + '?canary=1', url + '#issuecomment-7', url.replace('/7', '/9007199254740993')]) {
    let writes = 0;
    const run = async (_, args) => {
      if (args[0] === 'api') return ok([[]]);
      writes++;
      return ok(value);
    };
    await assert.rejects(createTaskIssue({ ...input, run }), error => /receipt|URL/.test(error.message) && !error.message.includes('canary'));
    assert.equal(writes, 1);
  }
});
test('unreadable, malformed or misdirected standing issue lookups prevent writes', async () => {
  for (const result of [{ code: 1, stderr: 'HTTP 403' }, ok({ message: 'forbidden' }), ok([[row], null]), ok([[{ ...row, html_url: url.replace('group', 'other') }]]), ok([[{ ...row, number: 8 }]]), ok([[row], [row]])]) {
    let writes = 0;
    const run = async (_, args) => {
      if (args[0] === 'api') return args.includes('search/issues') ? ok({ items: [] }) : result;
      writes++;
      return ok(url);
    };
    await assert.rejects(createOrReuseTaskIssue({ ...input, run }), /lookup|inventory/i);
    assert.equal(writes, 0);
  }
});
test('later issue pages take precedence over a stale empty search', async () => {
  const calls = [];
  const run = async (_, args) => {
    calls.push(args);
    if (args[0] === 'api') return args.includes('search/issues') ? ok({ items: [] }) : ok([[{ ...row, title: 'Different', number: 8, html_url: url.replace('/7', '/8') }], [row]]);
    if (args[1] === 'view') return ok({ ...existing, body: input.body, state: 'OPEN' });
    return ok(url);
  };
  const issue = await createOrReuseTaskIssue({ ...input, run });
  assert.ok(calls[0].includes('--paginate') && calls[0].includes('--slurp'));
  assert.equal(issue.reused, true);
  assert.equal(calls.filter(a => a[1] === 'create').length, 0);
});
test('reconciliation after acknowledgement loss requires one exact identity from complete pages', async () => {
  for (const pages of [[[row], [row]], [[{ ...row, html_url: url.replace('group', 'other') }]], [[{ ...row, number: 8 }]], [[row], {}]]) {
    await assert.rejects(findRecentlyCreatedIssue({ ...input, run: async () => ok(pages), strict: true }), /lookup/);
  }
  const match = await findRecentlyCreatedIssue({ ...input, run: async () => ok([[{ ...row, title: 'Other', number: 8, html_url: url.replace('/7', '/8') }], [row]]), strict: true });
  assert.equal(match.number, 7);
});
test('refresh reads back the selected issue after success and after a lost reply', async () => {
  for (const [ack, readback, verified] of [
    [ok(url), 'stale', false],
    [{ code: 1, stderr: 'reply lost' }, input.body, true],
    [ok(url), input.body, true],
  ]) {
    let writes = 0;
    const run = async (_, args) => {
      if (args[1] === 'edit') {
        writes++;
        return ack;
      }
      return ok({ ...existing, state: 'OPEN', body: readback });
    };
    const result = await refreshTaskIssue({ ...input, existing, run });
    assert.equal(result.refreshed, verified);
    assert.equal(writes, 1);
  }
});
test('a stale issue number from a different project is never edited', async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return ok(url);
  };
  await assert.rejects(refreshTaskIssue({ ...input, existing: { ...existing, url: url.replace('group', 'other') }, run }), /identity|receipt|URL/);
  assert.equal(calls, 0);
});

test('a lost, truncated or unparsable reply can be reconciled without another write', async () => {
  for (const ack of [
    () => {
      throw new Error('unexpected EOF');
    },
    () => ok('invalid'),
    () => ({ code: 1, stderr: 'unexpected EOF' }),
  ]) {
    let writes = 0;
    const run = async (_, args) => {
      if (args[0] === 'api') return ok([[row]]);
      writes++;
      return ack();
    };
    const result = await createTaskIssue({ ...input, run });
    assert.equal(result.url, url);
    assert.equal(writes, 1);
  }
});

test('a failed read or write cannot disclose a private command in output', async () => {
  const failed = () => {
    throw Object.assign(new Error('Command failed: private-canary'), { code: 'EACCES' });
  };
  const redacted = error => !error.message.includes('private-canary') && /Permission denied/.test(error.message);
  await assert.rejects(createOrReuseTaskIssue({ ...input, run: failed }), redacted);
  await assert.rejects(createTaskIssue({ ...input, run: async (_, args) => (args[0] === 'api' ? ok([[]]) : failed()) }), redacted);
});

import { dispatch } from '../src/lib/git-hosting/commands.mjs';
import { getProvider } from '../src/lib/git-hosting/index.mjs';

for (const provider of ['github', 'gitlab', 'bitbucket']) {
  test(provider + ' rejects synthetic and conflicting issue creation receipts from the native API', async () => {
    const id = provider === 'gitlab' ? 'iid' : provider === 'github' ? 'number' : 'id';
    const root = provider === 'gitlab' ? 'https://gitlab.com/group/project/-' : provider === 'github' ? repository.url : 'https://bitbucket.org/group/project';
    const link = n => (provider === 'gitlab' ? { web_url: root + '/issues/' + n } : provider === 'github' ? { html_url: root + '/issues/' + n } : { links: { html: { href: root + '/issues/' + n } } });
    const execute = async data => {
      const host = getProvider(provider, { apiOnly: true, env: {}, maxAttempts: 1, fetch: async () => new globalThis.Response(JSON.stringify(data)) });
      return dispatch(host, ['issue', 'create', '--repo', repository.fullName, '--title', input.title, '--body', input.body], repository.fullName);
    };
    await assert.rejects(execute({ [id]: 7 }), /identity|receipt/);
    await assert.rejects(execute({ [id]: 7, ...link(8) }), /identity|receipt/);
    assert.equal((await execute({ [id]: 7, ...link(7) })).trim(), root + '/issues/7');
  });
}

test('post-create type failure and a still empty listing never authorize a new issue', async () => {
  let writes = 0;
  const run = async (_, args) => {
    if (args[0] === 'api') return args.includes('graphql') ? ok({ errors: [{}] }) : ok([[]]);
    writes++;
    return { code: 1, stderr: 'issue type "Bug" not found' };
  };
  await assert.rejects(createTaskIssue({ ...input, run, issueType: 'Bug' }), /not found/);
  assert.equal(writes, 1);
});

import { runCommand, getRepositoryFiles, getActiveWorkflows } from '../src/lib/github/fix/github.mjs';
test('the shared reader retains missing executables and distinguishes incomplete inventories from empty ones', async () => {
  const missing = await runCommand.raw('missing-issue-4461-executable', []);
  assert.equal(missing.code, 'ENOENT');
  for (const payload of [
    { error: 'denied', files: [], workflows: [] },
    { errors: [{}], files: [], workflows: [] },
    { files: [null], workflows: 'missing' },
  ]) {
    const run = async (_, args) => ok(args.includes('--slurp') ? [payload] : payload);
    const warnings = [];
    const tree = await getRepositoryFiles(repository, 'main', run, line => warnings.push(line));
    assert.deepEqual(tree, { files: [], truncated: true });
    assert.ok(warnings.length);
    assert.equal(await getActiveWorkflows(repository, run, line => warnings.push(line)), null);
  }
});
