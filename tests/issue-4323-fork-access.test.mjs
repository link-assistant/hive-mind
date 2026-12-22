/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSolveMode } from '../src/lib/cli/solve/mode.mjs';

const fork = { headRefName: 'fix/links', body: 'Fixes #298', state: 'OPEN', headRepositoryOwner: { login: 'contributor' }, headRepository: { name: 'ui' }, isCrossRepository: true, maintainerCanModify: false };
const target = { owner: 'upstream', repo: 'ui', prNumber: 300 };

async function resolve({ auto = false, data = fork, argv = {}, skipForkForPrivateUpstream = false, viewer = 'maintainer', failPost = false } = {}) {
  const notices = [];
  const exits = [];
  const reads = [];
  const mode = await resolveSolveMode({
    ...target,
    argv,
    skipForkForPrivateUpstream,
    isPrUrl: !auto,
    isIssueUrl: auto,
    urlNumber: auto ? 298 : 300,
    processAutoContinueForIssue: async () => ({ isContinueMode: auto, prNumber: 300, issueNumber: 298, prBranch: 'fix/links' }),
    githubLib: {
      ghPrView: async ({ jsonFields }) => {
        reads.push(jsonFields);
        return { code: 0, data };
      },
    },
    $: async () => ({ code: 0, stdout: viewer }),
    reportStop: async notice => {
      notices.push(notice);
      return { posted: !failPost };
    },
    log: async () => {},
    safeExit: async (...args) => exits.push(args),
    reportError: error => assert.fail(error),
    cleanErrorMessage: error => error.message,
  });
  return { notices, exits, reads, mode, argv };
}

for (const auto of [false, true]) {
  test(`denied outside fork stops before setup on ${auto ? 'issue auto-continue' : 'direct PR'} even without fork flags`, async () => {
    const { exits, notices, reads } = await resolve({ auto });
    assert.equal(exits.length, 1);
    assert.equal(exits[0][0], 1);
    assert.equal(exits[0][2].skipPreExit, true);
    assert.match(reads[0], /maintainerCanModify/);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].targetNumber, 300);
    assert.equal(notices[0].noticeAuthor, 'maintainer');
    for (const phrase of ['@contributor', '@upstream', '@maintainer', 'Allow edits by maintainers', 'close', 'force', 'CI', 'secrets', 'vulnerabilities']) assert.ok(notices[0].body.includes(phrase), phrase);
  });
}

test('auto-fork, auto-merge, private upstream routing and failed comment delivery cannot override denial', async () => {
  const { exits, notices } = await resolve({ auto: true, skipForkForPrivateUpstream: true, failPost: true, argv: { autoMerge: true, autoFork: true, allowToPushToContributorsPullRequestsAsMaintainer: true } });
  assert.equal(exits.length, 1);
  assert.equal(notices.length, 1);
});

test('missing permissions and unreadable auto-continue metadata fail closed', async () => {
  const unknown = await resolve({ data: { ...fork, maintainerCanModify: null } });
  assert.match(unknown.notices[0].body, /did not confirm/);
  assert.equal(unknown.exits.length, 1);
  const unreadable = await resolve({ auto: true, data: null });
  assert.equal(unreadable.exits.length, 1);
});

test('own forks, same-repo PRs and read-only previews do not request edits', async () => {
  for (const options of [{ viewer: 'Contributor' }, { data: { ...fork, isCrossRepository: false, headRepositoryOwner: { login: 'Upstream' } } }, { argv: { dryRun: true } }, { argv: { onlyPrepareCommand: true } }]) {
    const { exits, notices, argv } = await resolve(options);
    assert.deepEqual(exits, []);
    assert.deepEqual(notices, []);
    assert.equal(argv.outsideFork, undefined);
  }
});

test('allowed fork keeps its clone target and receives a single regular prompt warning, then revocation stops a restart', async () => {
  const { recheckForkSession, withForkSecurityNote, OUTSIDE_FORK_NOTE } = await import('../src/lib/github/repositories/fork-access.mjs');
  const { buildUserPrompt } = await import('../src/lib/prompts/codex.mjs');
  const { argv, exits, notices, mode } = await resolve({ data: { ...fork, maintainerCanModify: true } });
  assert.equal(argv.outsideFork, true);
  assert.equal(mode.forkOwner, 'contributor');
  assert.deepEqual(exits, []);
  assert.deepEqual(notices, []);
  const feedbackLines = withForkSecurityNote(argv, ['review updates']);
  assert.deepEqual(withForkSecurityNote(argv, feedbackLines), ['review updates', OUTSIDE_FORK_NOTE]);
  assert.equal(withForkSecurityNote({}, null), null);
  const prompt = buildUserPrompt({ ...target, argv, isContinueMode: true, feedbackLines });
  assert.equal(prompt.split(OUTSIDE_FORK_NOTE).length, 2);
  assert.match(OUTSIDE_FORK_NOTE, /outside contributor.*vulnerabilities.*fix/);
  assert.equal(await recheckForkSession({ ...target, argv, githubLib: { ghPrView: async () => ({ code: 0, data: fork }) }, $: async () => ({ code: 0, stdout: 'maintainer' }), log: async () => {}, safeExit: async code => exits.push(code), reportStop: async notice => notices.push(notice) }), false);
  assert.deepEqual(exits, [1]);
  assert.equal(notices.length, 1);
});
