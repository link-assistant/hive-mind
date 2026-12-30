import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { buildSolveArgs, partitionFixArgs } from '../src/lib/cli/fix/args.mjs';
import { inspectCi, runFixAll } from '../src/lib/cli/fix/all.mjs';
import { appliedUpgrades, findUpgrades } from '../src/lib/cli/fix/applied-upgrades.mjs';
import { buildFixCommandArgs, validateFixCommandOptions } from '../src/lib/telegram/commands/telegram-fix-command.mjs';

const ci = 'ci-cd';
const update = 'update-all-dependencies';
const parse = (...args) => partitionFixArgs(['owner/repo', '--all', ...args]);
const log = () => {};

test('CLI and Telegram keep maintenance flags out of individual solve commands', async () => {
  const { args } = buildFixCommandArgs('/fix --all owner/repo --repeat-on-major-minor --tool codex');
  assert.equal(await validateFixCommandOptions(args), null);
  const parsed = partitionFixArgs(args);
  assert.equal(parsed.mode, 'all');
  assert.equal(parsed.repeatOnMajorMinor, true);
  assert.equal(parse().repeatOnMajorMinor, false);
  assert.equal(parse().mergeDependabotPrs, true);
  assert.deepEqual(parsed.passthrough, ['--tool', 'codex']);
  for (const mode of [ci, update]) {
    const solve = buildSolveArgs({ issueUrl: 'issue', mode, passthrough: parsed.passthrough });
    assert.deepEqual(solve, ['issue', '--development-log', '--deep-analysis', '--auto-merge', ...(mode === ci ? [] : ['--update-all-dependencies']), '--tool', 'codex']);
    assert.match(await validateFixCommandOptions([...args, '--' + mode]), /one mode/);
    assert.equal(parse('--' + mode).mode, null);
  }
  assert.equal(partitionFixArgs(['owner/repo', '--cd-cd']).mode, ci);
  assert.match(await validateFixCommandOptions(['owner/repo', '--ci-cd', '--repeat-on-major-minor']), /requires --all/);
});

test('a solve without changes still rechecks the repository and permits final repairs', { timeout: 30000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'fix all '));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('../experiments/issue-4458-fix-preload.mjs', import.meta.url));
  const cli = fileURLToPath(new URL('../src/cli/fix.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=192', '--import', fixture, cli, 'fixture/project', '--all', '--tool', 'codex'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HIVE_MIND_SOLVE_NO_CHANGES_EXIT_CODE: '5' },
  });
  assert.ok((await stat(join(home, '.hive-mind', 'dependabot', 'actions.sqlite'))).isFile());
  const solves = stdout.match(/^Fixture solve .+$/gm);
  assert.deepEqual(
    solves.map(line => line.includes('--update-all-dependencies')),
    [false, true, false]
  );
  assert.ok(solves.every(line => line.endsWith('--tool codex')));
  assert.match(stdout, /maintenance finished with green CI/);
});

function scenario(states, args = [], options = {}) {
  const calls = [];
  const execute = async (mode, draft) => {
    if (mode === ci) assert.equal(draft.defaultBranch, 'main');
    calls.push(mode);
  };
  const inspect = async () => {
    assert.ok(states.length, 'unexpected CI check');
    return { green: states.shift(), draft: { defaultBranch: 'main', commit: { sha: 'base' } } };
  };
  const start = () => runFixAll(parse(...args), execute, { inspect, list: async () => [], upgrades: assert.fail, latest: assert.fail, log, ...options });
  return { calls, start };
}

test('independent 3 + 3 + 3 limits, with fresh Dependabot discovery and a green check after each repair', async () => {
  const lists = [[{ number: 2 }], [{ number: 3 }], []];
  const { calls, start } = scenario([false, false, false, true, false, false, false, true], [], { list: async () => lists.shift() });
  await start();
  assert.deepEqual(calls, [ci, ci, ci, update, update, update, ci, ci, ci]);
  assert.equal(lists.length, 0);
});

test('green CI and no Dependabot PRs still run the updater once, with no version probe', async () => {
  const { calls, start } = scenario([true, true]);
  await start();
  assert.deepEqual(calls, [update]);
});

test('red initial CI blocks dependencies and red final CI cannot report success', async () => {
  for (const initial of [true, false]) {
    const { calls, start } = scenario([...(initial ? [] : [true]), false, false, false, false]);
    await assert.rejects(start, initial ? /Initial CI.*3/ : /Final CI.*3/);
    assert.deepEqual(calls, [...(initial ? [] : [update]), ci, ci, ci]);
  }
});

test('outstanding PRs stop at three and partial update errors still trigger final repairs', async () => {
  for (const fail of [true, false]) {
    const list = async () => {
      if (fail) throw new Error('listing unavailable');
      return [{ number: 4 }];
    };
    const { calls, start } = scenario([true, false, true], [], { list });
    await assert.rejects(start, fail ? /listing unavailable/ : /still open.*#4/);
    assert.deepEqual(calls, [...Array(fail ? 1 : 3).fill(update), ci]);
  }
});

test('version repeats are independent of Dependabot and compare successive branch heads', async () => {
  const pairs = [];
  const { calls, start } = scenario([true, true], ['--repeat-on-major-minor', '--no-merge-dependabot-prs'], {
    list: assert.fail,
    latest: async () => ({ sha: 'head' + pairs.length }),
    upgrades: async (_, before, after) => {
      pairs.push([before, after]);
      return pairs.length === 1 ? ['a 1 → 2'] : [];
    },
  });
  await start();
  assert.deepEqual(calls, [update, update]);
  assert.deepEqual(pairs, [
    ['base', 'head0'],
    ['head0', 'head1'],
  ]);
});

test('preview both conditional phases without repeating, or create only the next issue with --no-solve', async () => {
  for (const [flag, green, expected] of [
    ['--dry-run', false, [ci, update]],
    ['--no-solve', false, [ci]],
    ['--no-solve', true, [update]],
  ]) {
    const { calls, start } = scenario([green], [flag], { list: assert.fail });
    await start();
    assert.deepEqual(calls, expected);
  }
});

const diff = (file, before, after) => `diff --git a/${file} b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
test('detect applied major/minor upgrades by file and package, ignoring patches, additions, downgrades and unrelated text', async () => {
  const changes = [diff('web/package.json', '{"dependencies":{"a":"^1.9.9"}}', '{"dependencies":{"a":"^2.0.0"}}'), diff('lib/requirements.txt', 'x==1.9.3', 'x==1.10.0'), diff('Cargo.toml', 'lib = "1.2.9"', 'lib = "1.2.10"'), diff('go.mod', 'require github.com/a/b v2.1.1', 'require github.com/a/b v1.1.1'), diff('README.md', 'x==1', 'x==2'), diff('package.json', '"version": "1"', '"version": "2"'), diff('package.json', '"other": "1"', '"added": "2"'), diff('.github/workflows/build.yml', 'uses: actions/checkout@v4', 'uses: actions/checkout@v5')].join('');
  const expected = ['a 1.9.9 → 2.0.0', 'x 1.9.3 → 1.10.0', 'actions/checkout 4 → 5'];
  assert.deepEqual(findUpgrades(changes), expected);
  assert.deepEqual(await appliedUpgrades(parse().repository, 'a', 'a', assert.fail), []);
  const run = async (command, args) => {
    assert.equal(command, 'gh');
    assert.equal(args[1], 'repos/owner/repo/compare/a...b');
    return { code: 0, stdout: changes };
  };
  assert.deepEqual(await appliedUpgrades(parse().repository, 'a', 'b', run), expected);
});

function fakeGitHub({ runs, statuses = [], checks = [], date, denied = false }) {
  return async (command, [action, path]) => {
    assert.equal(command, 'gh');
    assert.equal(action, 'api');
    const ok = obj => ({ code: 0, stdout: JSON.stringify(obj) });
    if (path === 'repos/owner/repo') return { code: 0, stdout: 'main' };
    if (path.endsWith('/languages')) return ok({});
    if (path.endsWith('/commits/main')) return ok({ sha: 'head', date });
    if (path.includes('/actions/workflows?')) return ok([{ workflows: [{ id: 1, state: 'active' }] }]);
    if (path.includes('/workflows/1/runs?')) return ok({ workflow_runs: [runs.length > 1 ? runs.shift() : runs[0]] });
    if (path.includes('/actions/runs?head_sha=')) return ok([{ workflow_runs: runs }]);
    if (path.includes('/check-runs?')) return ok([{ total_count: checks.length, check_runs: checks.map(row => ({ name: 'Build', app: { slug: 'external' }, ...row })) }]);
    if (path.includes('/status?')) return denied ? { code: 1, stderr: 'access denied' } : ok([{ total_count: statuses.length, sha: 'head', statuses: statuses.map(row => ({ id: 8, context: 'lint', ...row })) }]);
    throw new Error('Unexpected request ' + path);
  };
}

const passed = { id: 5, status: 'completed', conclusion: 'success', head_sha: 'head', head_branch: 'main', workflow_id: 1 };
const pending = { ...passed, status: 'queued', conclusion: null };
test('a new head with stale green history waits for registration and for queued CI before deciding', async () => {
  let polls = 0;
  const run = fakeGitHub({ runs: [{ ...passed, head_sha: 'previous' }, pending, { ...passed, conclusion: 'failure' }], date: new Date().toISOString() });
  const result = await inspectCi(parse(), { run, log, sleep: async () => assert.ok(++polls <= 2) });
  assert.equal(result.green, false);
  assert.equal(polls, 2);
});

test('a pending, cancelled, failed, unreadable or externally red check never authorizes updates', async () => {
  for (const options of [{ runs: [{ ...passed, head_branch: 'topic' }] }, { runs: [{ ...passed, conclusion: 'cancelled' }] }, { runs: [passed], statuses: [{ state: 'failure' }] }, { runs: [passed], checks: [{ ...passed, conclusion: 'failure' }] }]) {
    assert.equal((await inspectCi(parse(), { run: fakeGitHub(options), log })).green, false);
  }
  for (const flag of ['--no-wait-for-ci', '--ci-wait-timeout=0']) await assert.rejects(inspectCi(parse(flag), { run: fakeGitHub({ runs: [pending] }), log }), /still pending/);
  await assert.rejects(inspectCi(parse(), { run: fakeGitHub({ runs: [passed], denied: true }), log }), /access denied/);
  await assert.rejects(inspectCi(parse(), { run: fakeGitHub({ runs: [passed], checks: [{ ...passed, head_sha: 'other' }] }), log }), /identity/);
  assert.equal((await inspectCi(parse(), { run: fakeGitHub({ runs: [passed] }), log })).green, true);
});

test('GitLab and Bitbucket compare the new head against the old one in provider order', async () => {
  const file = 'requirements.txt';
  const changes = diff(file, 'p==1.1', 'p==1.2');
  for (const gl of [true, false]) {
    const request = async url => {
      assert.equal(url, gl ? 'project/repository/compare?from=old&to=new' : 'project/diff/new..old');
      return gl ? { diffs: [{ old_path: file, new_path: file, diff: changes.slice(changes.indexOf('@@')) }] } : changes;
    };
    const provider = { gl, bb: !gl, path: () => 'project', client: { request } };
    assert.deepEqual(await appliedUpgrades({}, 'old', 'new', assert.fail, provider), ['p 1.1 → 1.2']);
  }
});

test('the green decision is discarded if the branch moves during inspection', async () => {
  const github = fakeGitHub({ runs: [passed] });
  let reads = 0;
  const run = async (command, args) => {
    if (args[1].endsWith('/commits/main') && ++reads === 1) return { code: 0, stdout: '{"sha":"old"}' };
    if (args[1].includes('/commits/old/status?')) return { code: 0, stdout: '[{"sha":"old","statuses":[],"total_count":0}]' };
    return github(command, args);
  };
  const result = await inspectCi(parse(), { run, log, sleep: async () => assert.equal(reads, 2) });
  assert.equal(result.draft.commit.sha, 'head');
  assert.equal(reads, 4);
});

test('version lookup decodes file URLs and reports only a sanitized cause', async t => {
  const { getVersionInfo } = await import('../src/lib.mjs');
  const { writeFile } = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'package path '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = pathToFileURL(join(dir, 'package.json'));
  assert.equal(await getVersionInfo(url), 'unknown (ENOENT)');
  await writeFile(url, '{"version":"7.8.9"}');
  assert.match(await getVersionInfo(url), /7\.8\.9/);
});

test('an empty CI inventory cannot authorize updates, neutral and skipped follow shared pass policy', async () => {
  for (const conclusion of [null, 'neutral', 'skipped']) {
    const github = fakeGitHub({ runs: [{ ...passed, conclusion }] });
    const run = (cmd, args) => (!conclusion && args[1].includes('/runs?') ? { code: 0, stdout: JSON.stringify(args.includes('--slurp') ? [{ total_count: 0, workflow_runs: [] }] : { total_count: 0, workflow_runs: [] }) } : github(cmd, args));
    assert.equal((await inspectCi(parse(), { run, log })).green, Boolean(conclusion));
  }
});

test('partial update and final phase failures retain both diagnostics without logging credentials', async () => {
  for (const failedSave of [true, false]) {
    const messages = [];
    const secret = 'ghp_' + 'Q'.repeat(36);
    const state = { phase: 'Updates', attempt: 0 };
    const checkpoint = {
      state,
      save: async () => {
        if (failedSave && state.phase === 'Final') throw Object.assign(new Error('storage unavailable'), { fixCheckpointBlocked: true });
      },
    };
    const result = runFixAll(
      parse(),
      async mode => {
        throw new Error((mode === update ? 'update failed ' : 'repair failed ') + secret);
      },
      { checkpoint, inspect: async () => ({ green: false, draft: {} }), log: line => messages.push(line) }
    );
    await assert.rejects(result, error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /update failed/);
      assert.match(error.errors[1].message, failedSave ? /storage unavailable/ : /repair failed/);
      if (failedSave) assert.equal(error.fixCheckpointBlocked, true);
      assert.ok(![...messages, state.updateError, error.message, error.cause.message].join(' ').includes(secret));
      return true;
    });
  }
});
