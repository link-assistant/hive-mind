/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyReleaseAccess, verifyTag } from '../src/lib/github/automation/release/access.mjs';
import { selectAutomationToken } from '../src/lib/github/automation/automation-token.mjs';
import { readDelivery, deliverySection } from '../src/lib/github/merge/delivery-status.mjs';

const repository = 'link-assistant/hive-mind';
const head = '2d8499940bd2ad0c64cee934f79ffe0fbd0c54c5';
const tag = 'v2.67.0';
const service = () => new globalThis.Response('001f# service=git-receive-pack\n00000000', { headers: { 'content-type': 'application/x-git-receive-pack-advertisement' } });

test('resolved workflow credentials verify push advertisement with absent user permissions', async () => {
  for (const key of ['appToken', 'defaultToken', 'token']) {
    const { token } = selectAutomationToken({ [key]: 'ghs_' + key });
    let count = 0;
    await verifyReleaseAccess(repository, {
      token,
      api: async () => ({ full_name: repository }),
      request: async (url, options) => {
        assert.equal(url, 'https://github.com/' + repository + '.git/info/refs?service=git-receive-pack');
        assert.equal(options.redirect, 'error');
        assert.equal(options.method, undefined);
        assert.equal(options.headers.authorization, 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64'));
        count++;
        return service();
      },
    });
    assert.equal(count, 1);
  }
});

test('repository errors and explicit denials cannot authorize a missing release', async () => {
  for (const [meta, reason] of [
    [{ full_name: 'other/project' }, /identity mismatch/],
    [{ error: 'secret' }, /contains an error/],
    [{ permissions: { push: false } }, /explicitly denied/],
    [{ permissions: { push: null } }, /Malformed/],
    [{}, /absent/],
  ]) {
    await assert.rejects(verifyReleaseAccess(repository, { api: async () => ({ full_name: repository, ...meta }), token: Object.keys(meta).length ? 'ghs_example' : 'other', request: assert.fail }), reason);
  }
  for (const status of [401, 403, 404, 429, 503, 200, 0]) {
    const request = async () => {
      if (!status) throw new Error('private diagnostic');
      return new globalThis.Response('private diagnostic', { status });
    };
    await assert.rejects(verifyReleaseAccess(repository, { token: 'ghs_example', api: async () => ({ full_name: repository }), request }), error => !/private|example/.test(error.message) && /denied|Invalid|interrupted/.test(error.message));
  }
});

test('tag prefix collisions cannot confirm a target, and existing tags cannot be moved', async () => {
  const ref = { ref: 'refs/tags/' + tag, object: { type: 'commit', sha: head } };
  const options = { api: async () => ({ sha: head }), list: async () => [ref] };
  await verifyTag(repository, tag, head, options);
  await assert.rejects(verifyTag(repository, tag, '0'.repeat(40), { ...options, allowMissing: true }), /version commit/);
  const list = async () => [{ ...ref, ref: ref.ref + '-rc1' }];
  await verifyTag(repository, tag, head, { allowMissing: true, list, api: assert.fail });
  await assert.rejects(verifyTag(repository, tag, head, { list }), /Missing/);
});

test('failed release retains completed npm step and skipped downstream channels on the merge notice', async () => {
  const run = { id: 1, repository: { full_name: repository }, event: 'push', head_sha: head, head_branch: 'main', path: '.github/workflows/release.yml', status: 'completed', conclusion: 'failure', run_attempt: 1 };
  const job = { run_id: 1, head_sha: head, run_attempt: 1, status: 'completed', conclusion: 'failure' };
  const steps = ['Publish to npm', 'Set publish outputs', 'Create GitHub Release', 'Format GitHub release notes'].map((name, i) => ({ name, status: 'completed', conclusion: ['success', 'success', 'failure', 'skipped'][i] }));
  const jobs = [
    { ...job, id: 2, name: 'Pipeline Status' },
    { ...job, id: 3, name: 'Release', steps },
    { ...job, id: 4, name: 'Helm Release', conclusion: 'skipped' },
  ];
  const params = { owner: 'link-assistant', repo: 'hive-mind', sha: head, branch: 'main' };
  const record = await readDelivery(params, async args => ({ code: 0, stdout: JSON.stringify([args[1].includes('/jobs') ? { total_count: jobs.length, jobs } : { total_count: 1, workflow_runs: [run] }]) }));
  const message = deliverySection({ ...params, ...record });
  for (const part of ['Release failed', 'Publish to npm passed', 'Create GitHub Release failed', 'Helm Release skipped', 'Publication unverified']) assert.ok(message.includes(part), message);
});

import { publishedSource } from '../src/lib/github/automation/release/provenance.mjs';
import { createHash } from 'node:crypto';

test('repair uses npm gitHead and archive integrity and refuses unrelated versions or substituted bytes', async () => {
  const name = '@link-assistant/hive-mind';
  const version = '2.67.0';
  const dist = { tarball: 'https://registry.npmjs.org/' + name + '/-/hive-mind-' + version + '.tgz', integrity: 'sha512-' + createHash('sha512').update('package').digest('base64') };
  const read = (command, arg, revision) => {
    if (command === 'merge-base') return assert.equal(revision, head);
    if (arg === head + ':package.json') return JSON.stringify({ name, version });
    assert.equal(arg, head + ':CHANGELOG.md');
    return '## 2.67.0\n\n- Changes';
  };
  const run = (fields, archive = 'package') => publishedSource(version, { read, expected: head, fetchImpl: async url => (url === dist.tarball ? new globalThis.Response(archive) : globalThis.Response.json({ gitHead: head, name, version, dist, ...fields })) });
  assert.equal((await run({})).head, head);
  for (const fields of [{ version: '2.66.0' }, { name: 'other' }, { gitHead: '1'.repeat(40) }, { dist: {} }]) await assert.rejects(run(fields), /npm/);
  await assert.rejects(run({}, 'corrupt'), /integrity/);
});

import { releasePulls } from '../src/lib/github/automation/release/verification.mjs';
test('derive formatted release links from the exact tag, changelog and merge history', async () => {
  const options = { repository, tag, commitHashes: ['84becdc'], passedCommitSha: head };
  const list = async url => (url.includes('/tags?') ? [{ name: tag }, { name: 'v2.66.0' }] : [{ parents: [{}, {}], sha: 'a'.repeat(40) }]);
  const lookup = async (repo, sha) => {
    assert.equal(repo, repository);
    return sha === head ? [] : [4469];
  };
  assert.deepEqual(await releasePulls(options, list, lookup), [4469]);
  await assert.rejects(
    releasePulls(options, async () => [], lookup),
    /incomplete release tag list/
  );
});
