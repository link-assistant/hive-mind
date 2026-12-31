/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFakeGitHub } from '../experiments/issue-3354/fake-github.mjs';
import { loadSweeperState, saveSweeperState, sweepMergedPullRequests, searchMergedPullRequests } from '../src/lib/github/pulls/merged-pr-sweeper.mjs';

const start = Date.parse('2026-12-22T00:00:00Z');
const hour = 3600000;
const at = h => new Date(start + h * hour).toISOString();
const scope = 'repo:example/work';
const response = data => ({ code: 0, stdout: JSON.stringify(data) });
const complete = { incomplete_results: false, total_count: 0, items: [] };
async function file(t) {
  const dir = await mkdtemp(join(tmpdir(), 'merged-window-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
}

test('three failed sweeps and restart preserve a gap beyond 24 hours independently for each scope', async t => {
  const path = await file(t);
  const state = await loadSweeperState(path, start);
  const other = 'repo:example/other';
  const calls = [];
  const run = async args => {
    const q = args.find(a => a.startsWith('q='));
    calls.push(q);
    return q.includes(scope) ? { code: 1, stderr: 'interrupted' } : response(complete);
  };
  const sweep = (h, state, run) => sweepMergedPullRequests({ scopes: [scope, other], state, now: start + h * hour, run });
  await sweep(1, state, async () => response(complete));
  for (const h of [2, 19, 36]) assert.equal((await sweep(h, state, run)).errors.length, 1);
  await saveSweeperState(path, state);
  const recovered = await loadSweeperState(path);
  const fake = createFakeGitHub({
    repos: { 'example/work': { default_branch: 'main' } },
    prs: { 'example/work#3': { body: 'Fixes #1', base: 'other', merged: true, merged_at: at(3), linked: ['example/work#1'] } },
    issues: { 'example/work#1': { state: 'open' } },
    search: [{ repo: 'example/work', number: 3, merged_at: at(3) }],
  });
  const resume = async args => {
    if (args.includes('search/issues')) {
      const q = args.find(a => a.startsWith('q='));
      calls.push(q);
      if (q.includes(other) || Date.parse(q.split('>=')[1]) > Date.parse(at(3))) return response(complete);
    }
    return fake.run(args);
  };
  await sweep(37, recovered, resume);
  assert.deepEqual(fake.closeCalls(), ['example/work#1']);
  assert.ok(calls.at(-1).endsWith(at(13)));
  await sweep(38, recovered, resume);
  assert.ok(calls.at(-2).endsWith(at(14)));
  assert.equal(fake.closeCalls().length, 1);
});

test('partial, contradictory or malformed searches cannot advance a verified window', async () => {
  const item = { repository_url: 'https://api.github.com/repos/example/work', number: 3, pull_request: { merged_at: at(2) } };
  for (const data of [
    { ...complete, incomplete_results: true },
    { ...complete, total_count: 1 },
    { ...complete, total_count: 2, items: [item, item] },
    { ...complete, total_count: 1, items: [{}] },
    { ...complete, total_count: 1, items: [{ ...item, number: null }] },
  ]) {
    await assert.rejects(searchMergedPullRequests({ scope, since: at(0), run: async () => response(data) }));
  }
});
test('a corrupt sweep state must not silently reset the activation time', async t => {
  const path = await file(t);
  for (const text of ['{', JSON.stringify({ enabledAt: 'invalid', checked: {} }), JSON.stringify({ enabledAt: at(0), checked: [], windows: {} })]) {
    await writeFile(path, text);
    await assert.rejects(loadSweeperState(path));
    assert.equal(await readFile(path, 'utf8'), text);
  }
});

test('a search above the result cap splits the gap and verifies every page before advancing', async () => {
  const queries = [];
  const run = async args => {
    const query = args.find(a => a.startsWith('q='));
    queries.push(query);
    if (query.includes('>=')) return response({ ...complete, total_count: 1001 });
    const page = Number(args.find(a => a.startsWith('page=')).slice(5));
    const second = query.includes(at(2).slice(0, 19) + 'Z..');
    const totalCount = second ? 501 : 500;
    const items = Array.from({ length: Math.min(100, totalCount - (page - 1) * 100) }, (_, i) => ({ number: (second ? 500 : 0) + (page - 1) * 100 + i + 1, repository_url: 'https://api.github.com/repos/example/work', pull_request: { merged_at: at(second ? 3 : 1) } }));
    return response({ ...complete, total_count: totalCount, items });
  };
  const records = await searchMergedPullRequests({ scope, since: at(0), now: start + 4 * hour, run });
  assert.equal(records.length, 1001);
  assert.equal(queries.length, 12);
  assert.ok(queries[1].endsWith('merged:2026-12-22T00:00:00Z..2026-12-22T01:59:59Z'));
  assert.ok(queries.at(-1).endsWith('merged:2026-12-22T02:00:00Z..2026-12-22T04:00:00Z'));
});
