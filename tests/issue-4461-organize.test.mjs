/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OrganizationGitHubClient } from '../src/lib/github/organize/index.mjs';
import { applyOrganizationPlan, validateOrganizationPlan, verifyOrganizationPlan } from '../src/lib/organize/plan.mjs';
import { writeOrganizationAudit } from '../src/lib/organize/index.mjs';

const repositoryUrl = 'https://github.com/team/project';
const issue = { number: 7, id: 'I7', state: 'OPEN', url: repositoryUrl + '/issues/7', title: 'Sample', body: '', updatedAt: '2026-12-28T15:00:00Z', labels: [], issueType: null };
const label = { id: 'L1', name: 'one' };
const item = { issue: 7, expectedUpdatedAt: issue.updatedAt, type: null, addLabels: ['one'], removeLabels: [], reason: 'sample', confidence: 'high', documentationImpact: false };
const validate = (issues = [issue], labels = [label]) => validateOrganizationPlan({ issues: [item] }, { issues, labels });
const clientFor = run => new OrganizationGitHubClient({ repositoryUrl, run, log: () => {} });
const reply = data => ({ stdout: JSON.stringify({ data }) });
test('open collection and refresh request label cursors, reject incomplete and changing pages', async () => {
  for (const kind of ['open', 'refresh']) {
    for (const mode of ['missing', 'stale', 'cycle', 'good']) {
      let calls = 0;
      const client = clientFor(async (_, args) => {
        const query = args.find(value => value.startsWith('query='));
        const first = ++calls === 1;
        if (calls > 3) throw new Error('Too many requests');
        if (first) assert.match(query, /labels\(first:100\)\s*\{[^}]+\}\s*pageInfo/);
        const row = { ...issue, updatedAt: !first && mode === 'stale' ? 'changed' : issue.updatedAt, labels: { nodes: first ? [] : [label], pageInfo: { hasNextPage: first || mode === 'cycle', endCursor: mode === 'missing' ? null : 'N' } } };
        return reply({ repository: first && kind === 'open' ? { issues: { nodes: [row], pageInfo: { hasNextPage: false } } } : { issue: row } });
      });
      const collect = async () => (kind === 'open' ? (await client.fetchOpenIssues({ withContext: false }))[0] : client.fetchIssue(7));
      if (mode === 'good') assert.deepEqual((await collect()).labels, [label]);
      else await assert.rejects(collect, /cursor|changed/);
      assert.ok(calls <= 2);
    }
  }
});

test('truncated taxonomy, missing comments and repeated cursors cannot yield a partial snapshot', async () => {
  for (const op of ['fetchTaxonomy', 'fetchIssueComments', 'fetchLinkedPullRequests']) {
    let calls = 0;
    const client = clientFor(async () => {
      if (++calls > 2) throw new Error('too many calls');
      const page = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' } };
      return reply({ repository: { labels: page, issue: { comments: page, timelineItems: page } } });
    });
    await assert.rejects(() => client[op](7), /cursor/);
    assert.equal(calls, 2);
  }
  await assert.rejects(() => clientFor(async () => reply({ repository: { issue: null } })).fetchIssueComments(7));
});

test('GraphQL rejects a missing or conflicting mutation receipt and a failed process with output', async () => {
  const diff = { addLabels: [label], removeLabels: [] };
  for (const row of [null, { id: 'I9' }, { id: 'I7' }]) await assert.rejects(() => clientFor(async () => reply({ updateIssue: { issue: row } })).updateIssue(7, diff, issue));
  await assert.rejects(() => clientFor(async () => ({ ...reply({ updateIssue: { issue } }), killed: true })).updateIssue(7, diff, issue));
});

test('duplicate snapshots cannot authorize or confirm a metadata plan', () => {
  assert.throws(() => validate([issue, issue]));
  assert.throws(() => validate([issue], [label, label]));
  const updated = { ...issue, labels: [label] };
  assert.equal(verifyOrganizationPlan({ plan: validate(), issues: [issue, updated] }).ok, false);
});

test('verify even the final attempt without replaying denied or uncertain writes', async () => {
  for (const mode of ['lost', 'noop', 'denied', 'swapped']) {
    let writes = 0;
    const client = {
      fetchIssue: async () => (mode === 'swapped' ? { ...issue, id: 'other' } : mode === 'lost' && writes ? { ...issue, labels: [label] } : issue),
      updateIssue: async () => {
        writes++;
        if (mode === 'denied') throw new Error('HTTP 403');
        if (mode === 'lost') throw new Error('socket closed');
      },
    };
    const result = await applyOrganizationPlan({ plan: validate(), issues: [issue], client, maxAttempts: mode === 'lost' ? 1 : 3 });
    assert.equal(writes, mode === 'swapped' ? 0 : 1, mode);
    assert.equal(result.counts.changed, mode === 'lost' ? 1 : 0, mode);
  }
});

test('concurrent organizer audit names preserve both private records and refuse directory substitution', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'organize-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const save = id => writeOrganizationAudit({ id }, { stateDir, now: new Date(0) });
  const files = await Promise.all([save(1), save(2)]);
  assert.notEqual(files[0], files[1]);
  for (const [index, path] of files.entries()) {
    assert.equal(JSON.parse(await readFile(path, 'utf8')).id, index + 1);
    assert.equal((await stat(path)).mode & 0o077, 0);
  }
  const dir = join(stateDir, 'organize-audits');
  await rm(dir, { recursive: true });
  await symlink(stateDir, dir);
  await assert.rejects(() => save(3));
});
