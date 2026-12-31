/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPausedTaskCommand } from '../src/lib/sessions/pause.mjs';
import { planKillRecovery } from '../src/lib/sessions/kill/resume.mjs';
import { planKilledSessionResume } from '../src/lib/sessions/resume.mjs';
import { runFixAll } from '../src/lib/cli/fix/all.mjs';
import { partitionFixArgs } from '../src/lib/cli/fix/args.mjs';

function session(mode = 'ci-cd', host = 'github.com', issues = 'issues', pulls = 'pull') {
  const url = 'https://' + host + '/team/project';
  return { command: 'fix', commandAlias: 'fix', url, args: [url, '--' + mode, '--tool', 'codex', '--think', 'high', '--resume=stale'], resolvedIssueUrl: url + '/' + issues + '/270', resolvedPullRequestUrl: url + '/' + pulls + '/271', pauseWorkingDirectory: '/tmp/work space' };
}
const plan = (sessionInfo, attempts = 0) => planKilledSessionResume({ sessionInfo, attempts, maxAttempts: 5, lastSessionId: 'agent-id' });
for (const mode of ['ci-cd', 'update-all-dependencies']) {
  for (const host of [['github.com'], ['gitlab.com', '-/issues', '-/merge_requests'], ['bitbucket.org', 'issues', 'pull-requests']]) {
    test('resume ' + mode + ' on existing ' + host[0] + ' PR with original tool settings', () => {
      const info = session(mode, ...host);
      const { command, attempt } = plan(info);
      assert.equal(attempt, 1);
      assert.equal(command.binary, 'solve');
      assert.equal(command.args[0], info.resolvedPullRequestUrl);
      assert.deepEqual(command.args.slice(-6), ['--tool', 'codex', '--think', 'high', '--resume', 'agent-id']);
      assert.equal(command.args.includes('--update-all-dependencies'), mode !== 'ci-cd');
      assert.ok(!command.args.includes('--resume=stale'));
      const manual = buildPausedTaskCommand(info, 'agent-id');
      assert.deepEqual(manual.args, info.args);
      assert.deepEqual(manual.launch.args.slice(-4), ['--working-directory', info.pauseWorkingDirectory, '--resume', 'agent-id']);
      assert.ok(manual.launch.args.includes(info.resolvedPullRequestUrl));
      assert.deepEqual(plan({ ...info, args: manual.args }, 1).command, command);
    });
  }
}
test('unverified or intentionally skipped handoffs cannot replay preparation', async () => {
  const info = session();
  for (const changes of [{ resolvedIssueUrl: null, resolvedPullRequestUrl: null }, { resolvedPullRequestUrl: 'https://github.com/other/project/pull/1' }, { fixProgress: { phase: 'waiting-for-ci' } }, ...['--dry-run', '--no-solve'].map(flag => ({ args: [...info.args, flag] }))]) {
    const target = { ...info, ...changes };
    assert.equal(plan(target).reason, 'fix-handoff-unverified');
    assert.equal(buildPausedTaskCommand(target, 'agent-id'), null);
  }
  assert.equal(plan(info, 5).reason, 'max-attempts-reached');
  assert.equal(planKilledSessionResume({ sessionInfo: info }).reason, 'no-session-id');
  const check = (killed, stopped) => planKillRecovery({ sessionInfo: { ...info, stopRequestedByUser: stopped }, killed, env: {}, readLastSessionId: async () => 'agent-id' });
  assert.equal((await check(true, true)).reason, 'stopped-by-user');
  assert.equal((await check(false, false)).reason, 'not-killed');
  assert.equal((await check(true, false)).shouldResume, true);
});
test('failure of final repair keeps the update failure as well', async () => {
  let first = true;
  await assert.rejects(
    runFixAll(
      partitionFixArgs(['team/project', '--all']),
      async mode => {
        throw new Error(mode);
      },
      {
        inspect: async () => {
          const green = first;
          first = false;
          return { green, draft: { commit: { sha: 'base' } } };
        },
        log: () => {},
      }
    ),
    error => {
      assert.deepEqual(
        error.errors.map(e => e.message),
        ['update-all-dependencies', 'ci-cd']
      );
      return true;
    }
  );
});
