/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { repository, packages, dependencies, indexPath } from '../experiments/issue-4461/dependency-sources.mjs';
import { baseline, compare, changedDependencies, queryFor, signals, summarize } from '../experiments/issue-4461/upstream-signals.mjs';

test('every resolved version and deployment pin has an owner or an explicit coverage gap', async () => {
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  assert.deepEqual(changedDependencies(index, await dependencies()), []);
  const previous = JSON.parse(await readFile(baseline, 'utf8'));
  const owners = [
    ...new Set(
      Object.values(index)
        .map(row => row[0])
        .filter(Boolean)
    ),
  ].sort();
  assert.deepEqual(Object.keys(previous).sort(), owners);
  assert.deepEqual(compare(previous, previous), {});
  assert.deepEqual(
    Object.keys(index).filter(key => index[key][0] === null),
    ['npm:@dotenvx/providers', 'npm:libphonenumber-js']
  );
  for (const required of ['npm:command-stream', 'npm:@openai/codex', 'github:actions/checkout', 'container:docker', 'crate:link-cli', 'node:nodejs/node']) assert.ok(index[required]?.[0]);
});
test('include nested overrides, aliases and optional artifacts without installing them', () => {
  const entries = packages({ packages: { '': {}, 'node_modules/x/node_modules/@a/b': { optional: true, version: '1' }, 'node_modules/tool': { name: 'other', version: '2' } } });
  assert.deepEqual(
    entries.map(({ name, version }) => [name, version]),
    [
      ['@a/b', '1'],
      ['other', '2'],
    ]
  );
  const original = { 'npm:x': ['a/b', '1', '2'], 'npm:y': ['c/d', '3'] };
  assert.deepEqual(
    changedDependencies(
      original,
      new Map([
        ['npm:x', new Map([['1', null]])],
        ['github:new', new Map([['3', null]])],
      ])
    ),
    ['npm:x', 'npm:y', 'github:new']
  );
});
test('resolve owner shorthand and reject unrelated origins and query fragments', () => {
  assert.equal(repository({ repository: 'cli/cli' }), 'cli/cli');
  assert.equal(repository({ repository: { url: 'git+https://github.com/project/repo.git' } }), 'project/repo');
  assert.equal(repository({ homepage: 'https://unrelated.invalid/github.com/project/repo' }), null);
  assert.throws(() => queryFor(['org/repo"query']), /Invalid repository/);
});
test('release and popular issue changes are comparable without disclosing raw content', async () => {
  const repo = 'org/package';
  const item = { number: 3, title: 'private-title', body: 'private-body', repository: { nameWithOwner: repo } };
  const release = { releases: { nodes: [{ tagName: 'v1', description: 'private-notes' }] } };
  const base = summarize(repo, release, { nodes: [item] });
  assert.doesNotMatch(JSON.stringify(base), /private/);
  assert.notDeepEqual(base, summarize(repo, release, { nodes: [{ ...item, body: 'changed' }] }));
  assert.notDeepEqual(base, summarize(repo, { releases: { nodes: [{ tagName: 'v1', description: 'changed' }] } }, { nodes: [item] }));
  assert.deepEqual(summarize(repo, null, { nodes: [] }), { unavailable: true });
  assert.deepEqual(summarize(repo, { releases: { nodes: [null] } }, { nodes: [] }), { unavailable: true });
  assert.deepEqual(summarize(repo, { ...release, isPrivate: true }, { nodes: [item] }), { unavailable: true });
  assert.deepEqual(summarize(repo, { releases: { nodes: [] } }, { nodes: [] }), { releases: [], issues: [] });
  const output = await signals({ one: [repo], two: [repo], three: ['org/other'] }, async repos => {
    assert.equal(repos.length, 2);
    assert.match(queryFor(repos), /sort:reactions-desc/);
    return { [repo]: base };
  });
  assert.deepEqual(output['org/other'], { unavailable: true });
  assert.deepEqual(Object.keys(compare({ [repo]: base }, output)), ['org/other']);
  assert.deepEqual(Object.keys(compare(output, { [repo]: { issues: [], releases: [] } })), ['org/other', repo]);
});
test('equal popularity rank can reorder the same issue evidence without a review change', () => {
  const previous = {
    owner: {
      issues: [
        [3, 'x'],
        [8, 'y'],
      ],
      releases: [['v1', 'notes']],
    },
  };
  const after = issues => ({ owner: { issues, releases: previous.owner.releases } });
  assert.deepEqual(
    compare(
      previous,
      after([
        [8, 'y'],
        [3, 'x'],
      ])
    ),
    {}
  );
  for (const issues of [
    [
      [8, 'z'],
      [3, 'x'],
    ],
    [
      [8, 'y'],
      [4, 'x'],
    ],
    [[3, 'x']],
  ]) {
    assert.deepEqual(Object.keys(compare(previous, after(issues))), ['owner']);
  }
  assert.equal(previous.owner.issues[0][0], 3);
});

test('Telegram cutover remains isolated, integrity pinned and exercised before upstream review', async () => {
  const dir = 'experiments/issue-4461/anygram';
  const pkg = '@link-foundation/anygram';
  const lock = JSON.parse(await readFile(dir + '/package-lock.json', 'utf8'));
  const manifest = JSON.parse(await readFile(dir + '/package.json', 'utf8'));
  const entry = lock.packages['node_modules/' + pkg];
  assert.equal(entry.version, '0.6.1');
  assert.equal(manifest.dependencies[pkg], entry.version);
  assert.match(entry.integrity, /^sha512-/);
  const workflow = await readFile('.github/workflows/release.yml', 'utf8');
  const step = workflow.split('      - name: Rehearse offline Telegram receipt handoff and rollback\n')[1]?.split('      - name:')[0];
  assert.ok(step);
  assert.match(step, /^ {8}run: \|\n/);
  assert.deepEqual(
    step
      .trim()
      .split('\n')
      .slice(1)
      .map(line => line.trim()),
    ['node scripts/npm-install-with-retry.mjs ci --prefix ' + dir + ' --ignore-scripts --no-audit --no-fund', 'node ' + dir + '/cutover.mjs']
  );
});
