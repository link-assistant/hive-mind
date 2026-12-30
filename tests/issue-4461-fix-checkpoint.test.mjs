/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { planKillRecovery } from '../src/lib/sessions/kill/resume.mjs';
import { retainedFixCommand } from '../src/lib/sessions/pause.mjs';
import { openFixCheckpoint } from '../src/lib/cli/fix/checkpoint.mjs';
const fixture = fileURLToPath(new URL('../experiments/issue-4458-fix-preload.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli/fix.mjs', import.meta.url));
const repo = 'https://github.com/fixture/project';
for (const [mode, point, solves] of [
  ['ci-cd', 'ci', 0],
  ['update-all-dependencies', 'ci', 0],
  ['all', 'solve-1', 0],
  ['all', 'ack-2', 2],
  ['all', 'solve-3', 2],
]) {
  test('retained /fix --' + mode + ' after ' + point, { timeout: 30000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'fix recovery '));
    t.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, '.git'));
    const args = [repo, '--' + mode, '--tool', 'codex'];
    const env = { ...process.env, HOME: home, USERPROFILE: home, HIVE_MIND_PARENT_SESSION_ID: 'task-a', HIVE_MIND_SOLVE_NO_CHANGES_EXIT_CODE: '5', HIVE_MIND_FIX_RESTORE: '' };
    const start = options => promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--import', fixture, cli, ...args], { env: { ...env, ...options } });
    const run = await start({ FIXTURE_INTERRUPT: point }).catch(error => error);
    assert.equal(run.code, 93, run.stderr || run.stdout);
    const logPath = join(home, 'log');
    await writeFile(logPath, 'Session ID: stale-agent\n' + run.stdout);
    const sessionInfo = { command: 'fix', args, logPath, resolvedIssueUrl: repo + '/issues/' + (solves + 1), resolvedPullRequestUrl: repo + '/pull/17' };
    const plan = await planKillRecovery({ sessionInfo, killed: true, env: {} });
    assert.equal(plan.shouldResume, true, run.stdout);
    const manual = await retainedFixCommand(sessionInfo, logPath);
    assert.equal(manual.launch.args[4], plan.command.args[4]);
    const restore = plan.command.args[4];
    const id = JSON.parse(restore).id;
    const state = JSON.parse(await readFile(join(home, '.hive-mind', 'fix', id, 'progress.json')));
    assert.equal(state.pass.issue.url, repo + '/issues/' + (point === 'ack-2' ? 2 : solves + 1));
    if (point === 'ci') {
      assert.ok(state.pass.startedAt);
      if (mode === 'ci-cd') {
        const progress = join(home, '.hive-mind', 'fix', id, 'progress.json');
        await writeFile(progress, JSON.stringify({ ...state, pass: { ...state.pass, issue: { ...state.pass.issue, number: 27 } } }));
        const wrong = await start({ HIVE_MIND_FIX_RESTORE: restore }).catch(error => error);
        assert.match(wrong.stderr, /issue.*identity/i);
        assert.doesNotMatch(wrong.stdout, /Fixture solve/);
        await writeFile(progress, JSON.stringify(state));
      }
      assert.equal(plan.lastSessionId, null);
    }
    if (mode === 'all') assert.equal(state.phase, ['Initial', 'Updates', 'Final'][Number(point.at(-1)) - 1]);
    await assert.rejects(openFixCheckpoint([...args, '--verbose'], { home, env: { ...env, HIVE_MIND_FIX_RESTORE: restore } }), /different task/);
    const { stdout } = await start({ FIXTURE_SOLVES: String(solves), HIVE_MIND_FIX_RESTORE: restore });
    const calls = stdout.match(/^Fixture solve .+$/gm);
    assert.equal(calls.length, mode === 'all' ? 3 - solves : 1);
    if (point.startsWith('solve')) {
      assert.ok(calls[0].includes(repo + '/pull/17'));
      assert.ok(calls[0].endsWith('--working-directory ' + home + ' --resume fixture-agent-' + (solves + 1)));
    } else assert.ok(!stdout.includes('--resume '));
    if (point === 'ci') assert.ok(!stdout.includes('✅ Created issue:'));
    if (mode === 'all') assert.match(stdout, /maintenance finished with green CI/);
  });
}

test('remaining repair budget and a prior dependency error survive interruption', async () => {
  const { runFixAll } = await import('../src/lib/cli/fix/all.mjs');
  const { partitionFixArgs } = await import('../src/lib/cli/fix/args.mjs');
  const parsed = partitionFixArgs([repo, '--all']);
  for (const phase of ['Initial', 'Final']) {
    const state = { phase, attempt: 2, updateError: phase === 'Final' ? 'updater failed' : null };
    let repairs = 0;
    const run = runFixAll(
      parsed,
      async () => {
        repairs++;
      },
      { checkpoint: { state, save: async () => {} }, log: () => {}, inspect: async () => ({ green: false, draft: { defaultBranch: 'main' } }) }
    );
    await assert.rejects(run, phase === 'Final' ? /updater failed.*Final CI\/CD is not green after 3/ : /Initial CI\/CD is not green after 3/);
    assert.equal(repairs, 1);
  }
});
