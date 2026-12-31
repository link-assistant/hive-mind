/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkGitHubTerminalState } from '../src/lib/github/terminal-state.mjs';
import { finalizeSolveProcess } from '../src/lib/cli/solve/finalize.mjs';
import { getLastSolveProgress, resetSolveProgressForTests, solveProgressLogLine } from '../src/lib/cli/solve/progress.mjs';
import { buildCiStopExtraSection } from '../src/lib/telegram/ci-stop-telegram.mjs';
import { buildArgsFromParsedArgv } from '../src/lib/cli/option-forwarding.mjs';
import { getSolvePassthroughOptionNames } from '../src/lib/cli/hive/config.mjs';
import { parseArguments, SOLVE_OPTION_DEFINITIONS } from '../src/lib/cli/solve/config.mjs';

const noop = () => {};
const params = { owner: 'o', repo: 'ui', issueNumber: 337, prNumber: 341 };
const closed = { reason: 'issue_closed', message: 'Issue #337 was closed as not planned.' };
const held = { success: false, reason: closed.reason, mergeBlockers: [closed] };

async function finish(autoMergeResult, verificationError = null) {
  resetSolveProgressForTests();
  const lines = [];
  let exit;
  await finalizeSolveProcess({ argv: { autoMerge: true }, autoMergeResult, verificationError, getLogFile: noop, log: line => lines.push(line), closeSentry: noop, logActiveHandles: noop, cleanupTempDirectory: noop, formalAiIdleDuties: noop, safeExit: code => (exit = code) });
  return { exit, event: getLastSolveProgress(), log: lines.join('\n') };
}

test('both source issues closed as completed before solve, with no need to reopen either one', async () => {
  for (const [issueNumber, prNumber] of [
    [337, 341],
    [336, 340],
  ]) {
    const issue = JSON.parse(readFileSync(new URL(`../dev/log/issues/4420/pulls/4426/ui-${prNumber}/issue.json`, import.meta.url)));
    const commandRunner = async (strings, ...values) => {
      const command = String.raw(strings, ...values);
      const data = command.endsWith(`/issues/${issueNumber}`) ? { ...issue, number: issueNumber } : command.includes('/branches/') ? { name: command.split('/').at(-1) } : command.includes('/pulls/') ? { number: prNumber, state: 'open', merged: false, head: { ref: 'feature', repo: { full_name: 'o/ui' } }, base: { ref: 'main' } } : { full_name: 'o/ui', default_branch: 'main' };
      return { code: 0, stdout: JSON.stringify(data) };
    };
    const result = await checkGitHubTerminalState({ ...params, issueNumber, prNumber, commandRunner });
    assert.equal(result.terminal, false);
    assert.equal(result.data.issue.state_reason, 'completed');
    assert.deepEqual(result.mergeBlockers, []);
  }
});

test('only a ready PR held solely for closure finishes successfully without claiming a merge', async () => {
  const { exit, event, log } = await finish(held);
  assert.equal(exit, 0);
  assert.equal(event.decision, 'held');
  assert.equal(event.reason, closed.reason);
  const telegram = await buildCiStopExtraSection('solve.log', { readFile: async () => solveProgressLogLine(event) });
  for (const text of [log, telegram]) {
    assert.match(text, /ready.*auto-merge.*held.*closed/i);
    assert.doesNotMatch(text, /merged successfully|incomplete|failed/i);
  }
});

test('other blockers, unconfirmed notices and inconclusive verification remain failures', async () => {
  const other = { reason: 'issue_link_unverified' };
  for (const result of [null, { success: false, reason: 'issue_unavailable' }, { ...held, mergeBlockers: [] }, { ...held, mergeBlockers: [closed, other] }, { ...held, reason: other.reason, mergeBlockers: [other, closed] }, { ...held, notice: { error: 'EOF' } }]) {
    assert.equal((await finish(result)).exit, 1);
  }
  assert.equal((await finish({ ...held, mergeBlockers: [closed, other] })).event.mergeStop, other.reason);
  assert.equal((await finish(held, 'EOF')).exit, 1);
});

test('each GitHub reason can be switched independently through solve arguments', async () => {
  const parse = (...args) => parseArguments(undefined, () => ['https://github.com/o/ui/issues/337', '--auto-merge', ...args]);
  const defaults = await parse();
  const overrides = await parse('--no-auto-merge-completed-issues', '--no-auto-merge-duplicate-issues', '--auto-merge-not-planned-issues');
  const forwarded = buildArgsFromParsedArgv({ argv: overrides, definitions: SOLVE_OPTION_DEFINITIONS, optionNames: getSolvePassthroughOptionNames() });
  for (const flag of ['--no-auto-merge-completed-issues', '--no-auto-merge-duplicate-issues', '--auto-merge-not-planned-issues']) assert.ok(forwarded.includes(flag), flag);
  for (const [state, stateReason, allowed, overridden] of [
    ['closed', 'COMPLETED', true, false],
    ['CLOSED', 'DUPLICATE', true, false],
    ['closed', 'NOT_PLANNED', false, true],
    ['closed', null, false, false],
    ['closed', 'unrecognized', false, false],
    ['open', 'REOPENED', true, true],
  ]) {
    for (const [argv, expected] of [
      [defaults, allowed],
      [overrides, overridden],
    ]) {
      const commandRunner = async strings => ({ code: 0, stdout: JSON.stringify(strings.includes('/issues/') ? { number: 337, state, stateReason } : { full_name: 'o/ui', default_branch: 'main' }) });
      const result = await checkGitHubTerminalState({ ...params, prNumber: null, commandRunner, argv });
      assert.equal(result.terminal, false);
      assert.equal(result.mergeBlockers[0]?.reason, expected ? undefined : 'issue_closed', stateReason);
    }
  }
});

test('solve rechecks closure after CI, posts actionable holds, and merges only when allowed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'closure-'));
  const file = name => join(dir, name);
  const read = name => readFileSync(file(name), 'utf8');
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const sha = 'a'.repeat(40);
  writeFileSync(
    file('gh'),
    `#!/bin/sh
cd "${dir}" || exit 1
echo "$*" >> calls
case "$*" in
  *" -X POST "*) tee -a posts | sed 's@^{@{"id":341,@' ;;
  "pr diff "*) printf 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -0,0 +1 @@\n+test\n' ;;
  *"actions/runs"*) echo '[{"total_count":1,"workflow_runs":[{"event":"pull_request","name":"CI","id":1,"status":"completed","conclusion":"success","head_sha":"${sha}"}]}]' ;;
  "api repos/o/ui --jq {full_name:"*)
    if test -f probed && test -f reprobed; then echo 'HTTP 404' >&2; exit 1; fi
    if test -f probed; then touch reprobed; fi
    touch probed; echo '{"full_name":"o/ui","default_branch":"main"}' ;;
  "pr merge "*) touch merged; echo merged ;;
  "pr view 341 --repo o/ui --json number,state,headRefOid,baseRefName,mergeCommit")
    test -f merged || exit 1
    echo '{"number":341,"state":"MERGED","headRefOid":"${sha}","baseRefName":"main","mergeCommit":{"oid":"${'b'.repeat(40)}"}}' ;;
  "pr view "*) echo '{"headRefOid":"${sha}","isDraft":false,"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","body":"Fixes #337","state":"OPEN","changedFiles":1,"additions":1}' ;;
  "api repos/o/ui --jq .permissions") echo '{"push":true}' ;;
  "api repos/o/ui/pulls/341")
    if test -f merged; then echo '{"number":341,"merged":true,"state":"closed","base":{"ref":"main"}}'; exit 0; fi
    echo '{"number":341,"merged":false,"state":"open","body":"Fixes #337","head":{"repo":{"full_name":"o/ui"},"ref":"feature","sha":"${sha}"},"base":{"ref":"main"}}' ;;
  "api repos/o/ui/branches/feature") echo '{"name":"feature"}' ;;
  "api repos/o/ui/branches/main") echo '{"name":"main"}' ;;
  "api repos/o/ui/issues/12") echo '{"number":12,"state":"open"}' ;;
  "api repos/o/ui/issues/337")
    if test -f after && grep -q check-runs calls; then mv after issue; fi
    cat issue ;;
  "api repos/o/ui"|"api repos/o/ui --jq "*) echo '{"full_name":"o/ui","default_branch":"main"}' ;;
  *"issues/341/comments --paginate --slurp") if test -f dependency; then echo '[[{"id":70,"user":{"login":"solver"},"created_at":"2026-12-30T12:00:00Z","body":"## Working session summary. Depends on #12."}]]'; else echo '[[]]'; fi ;;
  */sub_issues*) echo '[[]]' ;;
  "api graphql "*) echo '[{"data":{"repository":{"pullRequest":{"closingIssuesReferences":{"pageInfo":{"hasNextPage":false},"nodes":[{"number":337,"repository":{"nameWithOwner":"o/ui"}}]}}}}}]' ;;
  */check-runs*) echo '[{"total_count":1,"check_runs":[{"id":1,"app":{"slug":"github-actions"},"head_sha":"${sha}","name":"tests","status":"completed","conclusion":"success"}]}]' ;;
  */commits/${sha}/status*) echo '[{"sha":"${sha}","total_count":0,"statuses":[]}]' ;;
  *) echo '[]' ;;
esac
`,
    { mode: 0o755 }
  );
  process.env.PATH = `${dir}:${oldPath}`;
  const { attemptAutoMerge, watchUntilMergeable } = await import('../src/lib/github/merge/auto-merge.mjs');
  const issue = reason => JSON.stringify({ number: 337, state: 'closed', state_reason: reason, body: '', title: 'Follow-up' });
  const run = async (before, after, options = {}, merge = attemptAutoMerge, expectedExit = 0) => {
    for (const name of ['posts', 'calls', 'merged', 'probed', 'reprobed']) rmSync(file(name), { force: true });
    writeFileSync(file('issue'), issue(before));
    writeFileSync(file('after'), issue(after));
    const argv = { autoMerge: true, autoMergeCiTimeout: 2000, autoMergeCiPollInterval: 50, closeCompletedParents: false, autoDeleteBranchOnMerge: true, ...options };
    const result = await merge({ ...params, argv, tempDir: file('work'), prBranch: 'feature' });
    if (merge === watchUntilMergeable && result.reason === 'issue_closed') assert.equal(getLastSolveProgress().decision, 'held');
    assert.equal((await finish(result)).exit, expectedExit, JSON.stringify({ result, calls: read('calls') }));
    return result;
  };
  for (const [before, after, options] of [
    ['not_planned', 'not_planned'],
    ['completed', 'not_planned'],
    ['duplicate', 'duplicate', { autoMergeDuplicateIssues: false }],
  ]) {
    const result = await run(before, after, options);
    assert.equal(result.reason, 'issue_closed');
    assert.equal(result.notice.posted, true);
    assert.doesNotMatch(read('calls'), /pr merge|delete/i);
    assert.match(read('posts'), /this pull request is ready.*issue_closed.*merge this pull request manually.*reopen issue #337/i);
  }
  for (const [before, after, options] of [
    ['completed', 'completed'],
    ['not_planned', 'duplicate'],
    ['not_planned', 'not_planned', { autoMergeNotPlannedIssues: true }],
  ]) {
    assert.equal((await run(before, after, options)).reason, 'merged');
    assert.match(read('calls'), /pr merge /);
  }

  writeFileSync(file('dependency'), 'open');
  const mixed = await run('completed', 'not_planned', {}, attemptAutoMerge, 1);
  assert.deepEqual(
    mixed.mergeBlockers.map(b => b.reason),
    ['issue_closed', 'merge_prerequisite']
  );
  assert.doesNotMatch(read('posts'), /manually|is ready/i);
  assert.equal((await run('completed', 'not_planned', { checkMergePrerequisites: false })).reason, 'issue_closed');
  rmSync(file('dependency'));

  // Exercise the monitoring loop with a clean checkout and no real cooldown.
  execFileSync('git', ['init', '-q', file('work')]);
  const realTimer = globalThis.setTimeout;
  t.after(() => {
    globalThis.setTimeout = realTimer;
  });
  globalThis.setTimeout = (fn, ms, ...args) => realTimer(fn, [120000, 10000].includes(ms) ? 1 : ms, ...args);
  const options = { autoRestartOnUnresolvedReviewThreads: false, checkMergePrerequisites: false, reviewBots: 'none' };
  const result = await run('not_planned', 'not_planned', options, watchUntilMergeable);
  assert.equal(result.reason, 'issue_closed');
  assert.equal(result.notice.posted, true);
  assert.doesNotMatch(read('calls'), /pr merge|delete/i);
  const manual = { ...options, autoMerge: false, autoRestartUntilMergeable: true };
  await run('not_planned', 'completed', manual, watchUntilMergeable);
  assert.doesNotMatch(read('posts'), /reopen/i);
  await run('completed', 'not_planned', manual, watchUntilMergeable);
  assert.match(read('posts'), /reopen issue #337/i);
  assert.equal((await run('completed', 'completed', options, watchUntilMergeable)).reason, 'auto-merged');
  assert.match(read('calls'), /pr merge /);
});
