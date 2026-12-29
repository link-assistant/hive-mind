/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { showResumeCommand } from '../src/lib/agents/claude/runtime/resume-output.mjs';
import { resumeForTool } from '../src/lib/cli/solve/resume-command.mjs';
import { buildCiEvidence } from '../src/lib/sessions/restart-evidence.mjs';
import { describePreservedWork } from '../src/lib/git/critical-error-commit.mjs';
test('one actionable resume block uses the actual target, working directory and original flags', async () => {
  for (const tool of ['claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini', 'antigravity']) {
    const target = 'https://github.com/o/r/issues/7';
    const argv = { _: [target], tool, _solveResumeExtraArgs: ['--auto-merge'] };
    const lines = [];
    const log = async line => lines.push(line);
    for (let i = 0; i < 3; i++) await showResumeCommand('sid', '/tmp/with space', undefined, 'model', log, argv);
    assert.equal(lines.filter(line => line.includes('To continue')).length, 1);
    assert.ok(lines.some(line => line.split(' ').includes(JSON.stringify(target)) && line.includes('"/tmp/with space"') && line.includes('--auto-merge')));
    assert.equal(resumeForTool({}, 'sid', '/tmp/test', tool), null);
    assert.match(resumeForTool({ ...argv, _solveTarget: 'https://gitlab.com/o/r/-/issues/8' }, 'sid', '/tmp/test', tool), /gitlab/);
  }
});
test('CI evidence includes individual job links and a recovery comment gives the apply command', () => {
  const link = 'https://github.com/o/r/actions/runs/1/job/2';
  assert.deepEqual(buildCiEvidence({ checks: [{ name: 'test', detailsUrl: link }, { name: 'lint' }] }), ['Failing check: test — ' + link, 'Failing check: lint']);
  const commit = 'c'.repeat(40);
  const note = describePreservedWork({ commit, committed: true, pushed: true, target: 'recovery-branch', recoveryBranch: 'recovery/task' });
  assert.ok(note.includes('git fetch origin refs/heads/recovery/task && git cherry-pick ' + commit));
});
