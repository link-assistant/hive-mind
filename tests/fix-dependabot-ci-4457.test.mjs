/**
 * Regression coverage for intermediate Dependabot merge workflows (#4457).
 * @hive-mind-test-suite default
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDependabotPullRequestsSection, mergeDependabotPullRequests, reconcileDependabot } from '../src/lib/github/fix/dependabot-merge.mjs';

const repository = { fullName: 'example/project' };
const pr = (number, extra = {}) => ({ number, baseRefName: 'main', headRefOid: 'head' + number, mergeable: 'MERGEABLE', ...extra });
const sha = number => String(number).padStart(40, 'a');
const workflow = (number, id, extra = {}) => ({ id, workflow_id: 123, head_sha: sha(number), head_branch: 'main', event: 'push', status: 'queued', run_attempt: 1, ...extra });
const ok = value => ({ code: 0, stdout: JSON.stringify(value) });
const failure = { code: 1, stderr: 'HTTP 403' };

function fixture(prs, { fail = [], view, list = number => [workflow(number, number)], cancel, rerun, read, mergeInfo, protection = false } = {}) {
  const identities = new Map();
  const events = [];
  const warnings = [];
  const run = async (command, args) => {
    const [group, action, number] = args;
    if (group === 'pr') {
      if (action === 'list') return ok(prs);
      if (action === 'merge') {
        events.push('merge ' + number);
        return fail.includes(Number(number)) ? failure : ok({});
      }
      if (action === 'view' && view && !args.includes('comments')) return ok(view(Number(number)));
      return { code: 0, stdout: '' };
    }
    if (action.includes('/branches/')) return protection === null ? failure : ok({ name: decodeURIComponent(action.split('/branches/')[1]), protected: protection });
    const pull = action.match(/\/pulls\/(\d+)$/);
    if (pull) {
      const n = Number(pull[1]);
      const entry = prs.find(item => item.number === n);
      return ok({ merged: true, merge_commit_sha: sha(n), base: { ref: entry.baseRefName }, head: { sha: entry.headRefOid }, ...mergeInfo?.(n) });
    }
    if (action.includes('/actions/runs?')) {
      const query = new URL(action, 'https://api.github.com').searchParams;
      const n = Number(query.get('head_sha').replace(/^a+/, ''));
      if (!args.includes('--paginate') || !args.includes('--slurp')) return failure;
      const runs = list(n);
      for (const row of runs) identities.set(row.id, row);
      return ok(runs.length ? runs.map(item => ({ workflow_runs: [item] })) : [{ workflow_runs: [], total_count: 0 }]);
    }
    const runApi = action.match(/\/actions\/runs\/(\d+)(?:\/(cancel|rerun))?$/);
    if (runApi) {
      const [, id, op] = runApi;
      if (!op) return ok({ ...identities.get(Number(id)), run_attempt: undefined, ...(read?.(Number(id)) || { status: 'completed', conclusion: 'cancelled', run_attempt: 1 }) });
      if (!args.includes('POST')) return failure;
      events.push(op + ' ' + id);
      return (op === 'cancel' ? cancel : rerun)?.(Number(id)) || ok({});
    }
    return ok({});
  };
  const options = { ciJournal: ':memory:', repository, run, warn: message => warnings.push(message), sleep: async () => {}, waitTimeoutMs: 0 };
  return { events, warnings, options, merge: extra => mergeDependabotPullRequests({ ...options, ...extra }) };
}

test('cancels all active push runs immediately, keeping the last merge and unrelated runs untouched', async () => {
  const gh = fixture([pr(3), pr(1), pr(2), pr(4, { isDraft: true })], {
    list: n => [workflow(n, n), workflow(n, n + 10, { status: 'in_progress' }), workflow(n, 44, { head_branch: 'other' }), workflow(n, 46, { status: 'completed' }), workflow(n, 47, { event: 'workflow_dispatch' }), workflow(n, 48, { event: 'pull_request' }), workflow(n, 49, { event: 'schedule' }), workflow(n, 50, { run_attempt: 2 })],
  });
  const result = await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'cancel 11', 'merge 2', 'cancel 2', 'cancel 12', 'merge 3']);
  assert.match(buildDependabotPullRequestsSection(result), /cancellation/i);
  assert.deepEqual(gh.warnings, []);
});

test('a failed last merge restores only the previous success, waiting for cancellation to settle', async () => {
  let polls = 0;
  const gh = fixture([pr(1), pr(2), pr(3)], {
    fail: [3],
    read: () => (++polls === 1 ? { status: 'in_progress', run_attempt: 1 } : null),
  });
  const result = await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'merge 2', 'cancel 2', 'merge 3', 'merge 3', 'rerun 2']);
  assert.match(buildDependabotPullRequestsSection(result), /re-?run/i);
  assert.equal(result.pullRequests[2].outcome, 'failed');
});

test('keeps one final run per base and catches late indexing without repeating requests', async () => {
  let reads = 0;
  const gh = fixture([pr(1), pr(2, { baseRefName: 'stable' }), pr(3)], { list: n => (n === 1 && ++reads === 1 ? [] : [workflow(n, n, { head_branch: n === 2 ? 'stable' : 'main' })]) });
  await gh.merge();
  assert.deepEqual(
    gh.events.filter(event => !event.startsWith('merge')),
    ['cancel 1']
  );
});

test('a queued last merge cannot displace the last confirmed merge', async () => {
  const gh = fixture([pr(1), pr(2)], { mergeInfo: n => ({ merged: n !== 2 }) });
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'merge 2', 'rerun 1']);
});

test('dry runs, a single merge and unconfirmed merge SHAs cannot cancel anything', async () => {
  const gh = fixture([pr(1), pr(2), pr(3)], { mergeInfo: n => (n === 1 ? { head: { sha: 'changed' } } : n === 2 ? { base: { ref: 'elsewhere' } } : { merged: false }) });
  await gh.merge({ dryRun: true });
  assert.deepEqual(gh.events, []);
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'merge 2', 'merge 3']);
  const single = fixture([pr(1)]);
  await single.merge();
  assert.deepEqual(single.events, ['merge 1']);
});

test('permission failures warn without blocking merges or restarting unrelated attempts', async () => {
  const gh = fixture([pr(1), pr(2)], {
    fail: [2],
    list: n => [workflow(n, 1), workflow(n, 2), workflow(n, 3)],
    cancel: id => (id === 1 ? failure : null),
    read: id => ({ status: 'completed', conclusion: id === 2 ? 'success' : 'cancelled', run_attempt: id === 3 ? 2 : 1 }),
  });
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'cancel 2', 'cancel 3', 'merge 2', 'merge 2']);
  assert.match(gh.warnings.join(' '), /403/);
});

test('a later reconciliation supersedes the initial winner in actual merge order', async () => {
  const prs = [pr(1, { mergeable: 'CONFLICTING' }), pr(2)];
  const gh = fixture(prs, { view: n => ({ ...pr(n), headRefOid: 'new', state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }), mergeInfo: n => (n === 1 ? { head: { sha: 'new' } } : {}) });
  const result = await gh.merge();
  assert.deepEqual(gh.events, ['merge 2']);
  await reconcileDependabot({ ...gh.options, result });
  assert.deepEqual(gh.events, ['merge 2', 'merge 1', 'cancel 2']);
  await reconcileDependabot({ ...gh.options, result });
  assert.equal(gh.events.length, 3);
});

test('a delayed Dependabot recreation supersedes the earlier push when its checks pass', async () => {
  let time = 0;
  const gh = fixture([pr(1, { mergeable: 'CONFLICTING' }), pr(2)], {
    view: n => ({ ...pr(n), state: 'OPEN', isDraft: false, headRefOid: 'recreated', statusCheckRollup: [], mergeStateStatus: 'CLEAN' }),
    mergeInfo: n => (n === 1 ? { head: { sha: 'recreated' } } : {}),
  });
  await gh.merge({
    waitTimeoutMs: 50,
    recreatePollMs: 10,
    now: () => time,
    sleep: async ms => {
      time += ms;
    },
  });
  assert.deepEqual(gh.events, ['merge 2', 'merge 1', 'cancel 2']);
});

test('restores every cancelled run after a failed tail and reports a stuck cancellation', async () => {
  let polls = 0;
  const gh = fixture([pr(1), pr(2), pr(3)], {
    fail: [2, 3],
    list: () => [workflow(1, 1), workflow(1, 2), workflow(1, 3)],
    read: id => {
      if (id !== 3) return null;
      polls++;
      return { status: 'queued', run_attempt: 1 };
    },
  });
  await gh.merge();
  assert.deepEqual(gh.events.slice(-2), ['rerun 1', 'rerun 2']);
  assert.ok(polls > 1 && polls <= 16);
  assert.match(gh.warnings.join(' '), /Run 3/);
});

test('rechecks transient merge and rerun states before declaring failure', async () => {
  let reads = 0;
  let requests = 0;
  const gh = fixture([pr(1), pr(2)], {
    fail: [2],
    mergeInfo: () => ({ merged: ++reads > 1 }),
    rerun: () => (++requests === 1 ? { code: 1, stderr: 'HTTP 409' } : null),
  });
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'merge 2', 'merge 2', 'rerun 1', 'rerun 1']);
  assert.deepEqual(gh.warnings, []);
});

test('a late observation of an earlier external merge cannot cancel a newer push', async () => {
  const gh = fixture([pr(1, { mergeable: 'CONFLICTING' }), pr(2)], {
    view: n => ({ ...pr(n), state: 'MERGED', headRefOid: 'updated' }),
    mergeInfo: n => ({ head: { sha: n === 1 ? 'updated' : 'head2' }, merged_at: '2026-12-01T00:00:0' + n + 'Z' }),
  });
  const result = await gh.merge();
  await reconcileDependabot({ ...gh.options, result });
  assert.deepEqual(gh.events, ['merge 2', 'cancel 1']);
});

test('a full Dependabot listing includes older pages before choosing the last merge', async () => {
  const prs = Array.from({ length: 101 }, (_, index) => pr(index + 1, { isDraft: index > 0 && index < 100 }));
  const gh = fixture(prs, { view: n => ({ ...pr(n), author: { login: 'app/dependabot' }, state: 'OPEN' }) });
  const run = async (command, args) => {
    if (args[0] === 'pr' && args[1] === 'list') return ok(prs.slice(1));
    if (args[0] === 'api' && args[1].includes('/pulls?')) {
      if (!args.includes('--paginate')) return failure;
      return { code: 0, stdout: '101\n1\n1\n' };
    }
    return gh.options.run(command, args);
  };
  await gh.merge({ run });
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'merge 101']);
});

test('a lost cancellation receipt cannot trigger another POST or imply a confirmed cancellation', async () => {
  const gh = fixture([pr(1), pr(2)], { cancel: () => ({ code: 1, stderr: 'connection reset by peer' }) });
  const result = await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'cancel 1', 'merge 2']);
  const ci = result.pullRequests[0].mergeCi;
  assert.deepEqual(ci.cancelled, []);
  assert.deepEqual(ci.unconfirmed, [{ id: 1, attempt: 1 }]);
  assert.match(gh.warnings.join(' '), /unconfirmed.*connection reset/i);
  assert.doesNotMatch(buildDependabotPullRequestsSection(result), /requested cancellation/);
});

test('incomplete push history and a missing attempt cannot authorize cancellation or rerun', async () => {
  const gh = fixture([pr(1), pr(2)], { list: n => [workflow(n, 1), workflow(n, 2, { workflow_id: undefined })] });
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'merge 2']);
  assert.match(gh.warnings.join(' '), /incomplete/);
  const missing = fixture([pr(1), pr(2)], { fail: [2], list: n => [workflow(n, 1), workflow(n, 2, { run_attempt: undefined })], read: () => ({ status: 'completed', conclusion: 'cancelled' }) });
  await missing.merge();
  assert.deepEqual(missing.events, ['merge 1', 'cancel 1', 'merge 2', 'merge 2']);
  assert.match(missing.warnings.join(' '), /verify the attempt/);
});

test('a different SHA in the commit response prevents cancellation of the incomplete inventory', async () => {
  const gh = fixture([pr(1), pr(2)], { list: n => [workflow(n, n), workflow(99, 45)] });
  await gh.merge();
  assert.deepEqual(gh.events, ['merge 1', 'merge 2']);
  assert.match(gh.warnings.join(' '), /incomplete/);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('cancellation first visible on poll 16 still restores the final successful merge', async () => {
  let reads = 0;
  const gh = fixture([pr(1), pr(2)], { fail: [2], read: () => (++reads <= 15 ? { status: 'in_progress', run_attempt: 1 } : null) });
  await gh.merge();
  assert.deepEqual(
    gh.events.filter(e => e.startsWith('rerun')),
    ['rerun 1']
  );
});
test('an empty later pass reopens owned obligations after rate limits but never repeats an uncertain POST', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dependabot-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const ciJournal = join(dir, 'actions.sqlite');
  const reset = { code: 1, stderr: 'connection reset by peer' };
  const first = fixture([pr(1), pr(2)], { fail: [2], list: () => [1, 2, 3, 4].map(id => workflow(1, id)), cancel: id => (id === 2 ? reset : null), read: id => (id === 3 ? { ...workflow(1, id), run_attempt: 2, status: 'completed', conclusion: 'cancelled' } : null), rerun: id => (id === 4 ? reset : { code: 1, stderr: 'HTTP 429 Too Many Requests' }) });
  await first.merge({ ciJournal });
  const next = fixture([], { read: id => ({ ...workflow(1, id), status: 'completed', conclusion: 'cancelled' }) });
  await next.merge({ ciJournal, dryRun: true });
  assert.deepEqual(next.events, []);
  await next.merge({ ciJournal });
  await next.merge({ ciJournal });
  assert.deepEqual(next.events, ['rerun 1']);
  assert.match(next.warnings.join(' '), /unconfirmed/i);
});

import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { cancellationJournal } from '../src/lib/github/fix/dependabot-journal.mjs';

test('a contested cancellation receipt cannot stall polling or permit two owners', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-journal-'));
  const path = join(dir, 'requests.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = await cancellationJournal(repository.fullName, path);
  t.after(() => journal.close());
  const writer = new DatabaseSync(path);
  writer.exec('BEGIN IMMEDIATE');
  const entry = { ...pr(1), mergeCi: { sha: sha(1) } };
  const item = { id: 41, attempt: 1 };
  let released = false;
  const release = setTimeout(() => {
    writer.exec('ROLLBACK');
    released = true;
  }, 100);
  try {
    assert.equal(await journal.reserve(entry, item), 1);
    assert.ok(released);
    assert.equal(await journal.reserve(entry, item), 0);
  } finally {
    clearTimeout(release);
    writer.close();
  }
});

test('protected or inaccessible bases cannot authorize cancellation', async () => {
  for (const protection of [true, null]) {
    const gh = fixture([pr(1), pr(2)], { protection });
    await gh.merge();
    assert.deepEqual(gh.events, ['merge 1', 'merge 2']);
    assert.match(gh.warnings.join(' '), /protected|protection/);
  }
});

test('a queued merge remains observable and is never submitted twice', async () => {
  let merged = false;
  const gh = fixture([pr(1), pr(2)], { mergeInfo: n => ({ merged: n === 1 || merged }), view: n => ({ ...pr(n), state: merged ? 'MERGED' : 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }) });
  const result = await gh.merge();
  await reconcileDependabot({ ...gh.options, result });
  merged = true;
  await reconcileDependabot({ ...gh.options, result });
  assert.equal(result.pullRequests[1].outcome, 'merged');
  assert.equal(gh.events.filter(event => event === 'merge 2').length, 1);
});

import { settleDependabotCi } from '../src/lib/github/fix/dependabot-ci.mjs';

test('a late cancellation settles before solve without a later dependency pass', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-final-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let visible = false;
  let passed = false;
  const gh = fixture([pr(1), pr(2, { baseRefName: 'stable' }), pr(3)], {
    fail: [3],
    read: () => (visible ? null : { status: 'in_progress', run_attempt: 1 }),
    list: n => [workflow(n, n, { head_branch: n === 2 ? 'stable' : 'main', status: n === 2 || passed ? 'completed' : 'in_progress', conclusion: n === 2 || passed ? 'success' : null, run_attempt: n === 1 && passed ? 2 : 1 })],
  });
  const result = await gh.merge({ ciJournal: join(dir, 'requests.sqlite') });
  assert.ok(!gh.events.includes('rerun 1'));
  visible = true;
  const verify = async () => (await settleDependabotCi({ ...gh.options, result, log: () => {} })).map(item => [item.branch, item.status]);
  assert.deepEqual(await verify(), [
    ['main', 'pending'],
    ['stable', 'success'],
  ]);
  passed = true;
  assert.deepEqual(await verify(), [
    ['main', 'success'],
    ['stable', 'success'],
  ]);
  assert.equal(gh.events.filter(event => event === 'rerun 1').length, 1);
});
