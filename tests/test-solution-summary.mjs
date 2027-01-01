#!/usr/bin/env node

/**
 * Test suite for solution summary attachment functionality
 * Tests the --attach-solution-summary and --auto-attach-solution-summary options
 * Related issues:
 *   - https://github.com/link-assistant/hive-mind/issues/1263
 */

let testsPassed = 0;
let testsFailed = 0;

async function runTest(name, testFn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    await testFn();
    console.log('\x1b[32m\u2713 PASSED\x1b[0m');
    testsPassed++;
  } catch (error) {
    console.log(`\x1b[31m\u2717 FAILED: ${error.message}\x1b[0m`);
    testsFailed++;
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected "${expected}", got "${actual}"`);
  }
}

function assertTrue(value, message) {
  if (!value) {
    throw new Error(`${message}: expected truthy value`);
  }
}

function assertFalse(value, message) {
  if (value) {
    throw new Error(`${message}: expected falsy value`);
  }
}

console.log('\n================================================================================');
console.log('Unit Tests: Solution Summary Attachment (Issue #1263)');
console.log('================================================================================\n');

// Test that the option definitions exist in lib/cli/solve/config.mjs
console.log('📋 Option Definition Tests\n');

await runTest('SOLVE_OPTION_DEFINITIONS includes attach-solution-summary', async () => {
  const { SOLVE_OPTION_DEFINITIONS } = await import('../src/lib/cli/solve/config.mjs');
  assertTrue(SOLVE_OPTION_DEFINITIONS['attach-solution-summary'], 'Option should exist');
  assertEqual(SOLVE_OPTION_DEFINITIONS['attach-solution-summary'].type, 'boolean', 'Type should be boolean');
  assertEqual(SOLVE_OPTION_DEFINITIONS['attach-solution-summary'].default, false, 'Default should be false');
});

await runTest('SOLVE_OPTION_DEFINITIONS includes auto-attach-solution-summary', async () => {
  const { SOLVE_OPTION_DEFINITIONS } = await import('../src/lib/cli/solve/config.mjs');
  assertTrue(SOLVE_OPTION_DEFINITIONS['auto-attach-solution-summary'], 'Option should exist');
  assertEqual(SOLVE_OPTION_DEFINITIONS['auto-attach-solution-summary'].type, 'boolean', 'Type should be boolean');
  // Issue #1694: stabilized — default flipped from false to true (use --no-auto-attach-solution-summary to disable)
  assertEqual(SOLVE_OPTION_DEFINITIONS['auto-attach-solution-summary'].default, true, 'Default should be true (Issue #1694)');
});

// Test the attachSolutionSummary function (mock test)
console.log('\n📋 Function Export Tests\n');

await runTest('lib/github/solve/results.mjs exports checkForAiCreatedComments', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  assertTrue(typeof resultsLib.checkForAiCreatedComments === 'function', 'Function should be exported');
});

await runTest('lib/github/solve/results.mjs exports attachSolutionSummary', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  assertTrue(typeof resultsLib.attachSolutionSummary === 'function', 'Function should be exported');
});

// Issue #1728: Unified working-session summary helper used by all working
// session call sites (solve.mjs, lib/github/merge/auto-merge.mjs, lib/github/solve/watch.mjs).
await runTest('lib/github/solve/results.mjs exports maybeAttachWorkingSessionSummary (Issue #1728)', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  assertTrue(typeof resultsLib.maybeAttachWorkingSessionSummary === 'function', 'maybeAttachWorkingSessionSummary should be exported');
});

// Test that resultSummary is included in tool return types
console.log('\n📋 Tool Return Type Tests\n');

await runTest('lib/agents/tools/claude.mjs exports resultSummary in return type (by checking variable initialization)', async () => {
  // We can't easily test the return type without running the function,
  // but we can verify that the code was modified by checking if the variable is declared
  const fs = await import('fs');
  const claudeLib = fs.readFileSync('./src/lib/agents/tools/claude.mjs', 'utf-8');
  assertTrue(claudeLib.includes('let resultSummary = null'), 'resultSummary variable should be declared');
  assertTrue(claudeLib.includes('resultSummary, // Issue #1263'), 'resultSummary should be in return statements');
});

await runTest('lib/agents/tools/agent.mjs includes resultSummary in return type', async () => {
  const fs = await import('fs');
  const agentLib = fs.readFileSync('./src/lib/agents/tools/agent.mjs', 'utf-8');
  // Issue #1263: Agent now extracts lastTextContent from JSON output stream
  assertTrue(agentLib.includes('resultSummary: lastTextContent || null') || agentLib.includes('resultSummary: null'), 'resultSummary should be in return statements');
  assertTrue(agentLib.includes('lastTextContent'), 'lastTextContent variable should be declared for result summary');
});

await runTest('lib/agents/tools/codex.mjs includes resultSummary in return type', async () => {
  const fs = await import('fs');
  const codexLib = fs.readFileSync('./src/lib/agents/tools/codex.mjs', 'utf-8');
  // Issue #1263: Codex now extracts lastTextContent from JSON output stream
  assertTrue(codexLib.includes('resultSummary: lastTextContent || null') || codexLib.includes('resultSummary: null'), 'resultSummary should be in return statements');
  assertTrue(codexLib.includes('lastTextContent'), 'lastTextContent variable should be declared for result summary');
});

await runTest('lib/agents/tools/opencode.mjs includes resultSummary in return type', async () => {
  const fs = await import('fs');
  const opencodeLib = fs.readFileSync('./src/lib/agents/tools/opencode.mjs', 'utf-8');
  // Issue #1263: OpenCode now extracts lastTextContent from JSON output stream
  assertTrue(opencodeLib.includes('resultSummary: lastTextContent || null') || opencodeLib.includes('resultSummary: null'), 'resultSummary should be in return statements');
  assertTrue(opencodeLib.includes('lastTextContent'), 'lastTextContent variable should be declared for result summary');
});

// Test solve.mjs integration
console.log('\n📋 Integration Tests\n');

// Issue #1728 (commits 4f03aea51, 2bad866d0): solve.mjs no longer imports
// checkForAiCreatedComments / attachSolutionSummary directly; the shared
// maybeAttachWorkingSessionSummary helper owns that decision and calls both.
await runTest('maybeAttachWorkingSessionSummary uses checkForAiCreatedComments and attachSolutionSummary (Issue #1728)', async () => {
  const fs = await import('fs');
  const resultsLibSrc = fs.readFileSync('./src/lib/github/solve/results.mjs', 'utf-8');
  const helperStart = resultsLibSrc.indexOf('export const maybeAttachWorkingSessionSummary');
  assertTrue(helperStart > 0, 'maybeAttachWorkingSessionSummary should be defined in lib/github/solve/results.mjs');
  const helperSrc = resultsLibSrc.slice(helperStart);
  assertTrue(/await checkForAiCreatedComments\(workStartTime,/.test(helperSrc), 'helper should scope the AI-comment check to workStartTime');
  assertTrue(/await attachSolutionSummary\(/.test(helperSrc), 'helper should post through attachSolutionSummary');
  const solveMjs = fs.readFileSync('./src/cli/solve.mjs', 'utf-8');
  assertTrue(/const \{[^}]*\bmaybeAttachWorkingSessionSummary\b[^}]*\} = results;/.test(solveMjs), 'solve.mjs should take maybeAttachWorkingSessionSummary from lib/github/solve/results.mjs');
});

await runTest('maybeAttachWorkingSessionSummary skips attachment without posting when not applicable (Issue #1728)', async () => {
  const { maybeAttachWorkingSessionSummary } = await import('../src/lib/github/solve/results.mjs');
  const base = { resultSummary: 'Done.', workStartTime: new Date(), owner: 'o', repo: 'r', prNumber: 1, issueNumber: 2 };
  const failed = await maybeAttachWorkingSessionSummary({ ...base, argv: { attachSolutionSummary: true }, success: false });
  assertEqual(failed.reason, 'iteration_failed', 'failed iterations should not be summarised');
  assertFalse(failed.attached, 'failed iterations should not attach');
  const disabled = await maybeAttachWorkingSessionSummary({ ...base, argv: { attachSolutionSummary: false, autoAttachSolutionSummary: false } });
  assertEqual(disabled.reason, 'flag_disabled', 'both flags off should disable attachment');
  const noSummary = await maybeAttachWorkingSessionSummary({ ...base, argv: { attachSolutionSummary: true }, resultSummary: null });
  assertEqual(noSummary.reason, 'no_result_summary', 'missing resultSummary should skip attachment');
});

await runTest('solve.mjs extracts resultSummary from toolResult', async () => {
  const fs = await import('fs');
  const solveMjs = fs.readFileSync('./src/cli/solve.mjs', 'utf-8');
  assertTrue(solveMjs.includes('let resultSummary = toolResult.resultSummary'), 'resultSummary should be extracted from toolResult');
});

// Issue #1728: solve.mjs now delegates the attach decision to the shared
// maybeAttachWorkingSessionSummary helper. The helper itself reads
// argv.attachSolutionSummary / argv.autoAttachSolutionSummary, so we verify
// the helper is invoked (and therefore the flags are honoured) instead of
// looking for inline argv references in solve.mjs.
await runTest('solve.mjs delegates summary attachment to maybeAttachWorkingSessionSummary (Issue #1728)', async () => {
  const fs = await import('fs');
  const solveMjs = fs.readFileSync('./src/cli/solve.mjs', 'utf-8');
  assertTrue(solveMjs.includes('maybeAttachWorkingSessionSummary'), 'maybeAttachWorkingSessionSummary should be invoked from solve.mjs');
});

await runTest('maybeAttachWorkingSessionSummary handles --attach-solution-summary and --auto-attach-solution-summary flags (Issue #1728)', async () => {
  const fs = await import('fs');
  const resultsLibSrc = fs.readFileSync('./src/lib/github/solve/results.mjs', 'utf-8');
  assertTrue(resultsLibSrc.includes('argv.attachSolutionSummary'), 'helper should check argv.attachSolutionSummary');
  assertTrue(resultsLibSrc.includes('argv.autoAttachSolutionSummary'), 'helper should check argv.autoAttachSolutionSummary');
});

// Issue #1647 / #1728: The "did the AI post comments during this session?"
// check must start from the current work-session boundary, not the older
// feedback referenceTime. The helper now receives workStartTime as a parameter
// and forwards it to checkForAiCreatedComments.
await runTest('solve.mjs forwards workStartTime to summary helper (Issues #1647, #1728)', async () => {
  const fs = await import('fs');
  const solveMjs = fs.readFileSync('./src/cli/solve.mjs', 'utf-8');
  assertTrue(solveMjs.includes('const workStartTime = await startWorkSession'), 'startWorkSession return value should be captured');
  assertTrue(/maybeAttachWorkingSessionSummary\([^)]*workStartTime/.test(solveMjs), 'maybeAttachWorkingSessionSummary should be called with workStartTime');
  assertFalse(solveMjs.includes('checkForAiCreatedComments(referenceTime'), 'auto-attach must not use feedback referenceTime as the session comment scan boundary');
});

// Issue #1728: Auto-restart-until-mergeable iterations must call the helper
// after every successful tool execution, scoping the AI-comment check to the
// iteration's own start time.
await runTest('lib/github/merge/auto-merge.mjs invokes maybeAttachWorkingSessionSummary per iteration (Issue #1728)', async () => {
  const fs = await import('fs');
  const autoMerge = fs.readFileSync('./src/lib/github/merge/auto-merge.mjs', 'utf-8');
  assertTrue(autoMerge.includes('maybeAttachWorkingSessionSummary'), 'auto-merge should call the unified helper');
  assertTrue(autoMerge.includes('iterationStartTime'), 'auto-merge should capture iteration-scoped start time');
});

// Issue #1728: Watch-mode / temporary auto-restart iterations must do the same.
await runTest('lib/github/solve/watch.mjs invokes maybeAttachWorkingSessionSummary per iteration (Issue #1728)', async () => {
  const fs = await import('fs');
  const watch = fs.readFileSync('./src/lib/github/solve/watch.mjs', 'utf-8');
  assertTrue(watch.includes('maybeAttachWorkingSessionSummary'), 'watch should call the unified helper');
  assertTrue(watch.includes('iterationStartTime'), 'watch should capture iteration-scoped start time');
});

// Issue #1761: Working session summary comment must appear BEFORE the working
// session log comment so that on every PR the summary header is positioned
// above the (potentially huge) log it summarises. The order is enforced by
// having maybeAttachWorkingSessionSummary be invoked earlier in the source
// than the corresponding attachLogToGitHub call within each per-iteration
// success branch. We verify this at source-code level so a future refactor
// can't silently flip the ordering back.
console.log('\n📋 Comment Ordering Tests (Issue #1761)\n');

function findIterationCallIndex(source, callee, fromIndex = 0) {
  // Match the actual call (e.g. "await maybeAttachWorkingSessionSummary(")
  // rather than mere mentions inside comments. Returns the index of the first
  // `await callee(` occurrence at or after fromIndex.
  const re = new RegExp(`await\\s+${callee}\\s*\\(`, 'g');
  re.lastIndex = fromIndex;
  const m = re.exec(source);
  return m ? m.index : -1;
}

// The files also upload *failure* logs (Issues #1290, #1570, #2301) on paths
// that run instead of the success branch, and those calls sit earlier in the
// source. The ordering invariant is about the success branch, so locate the
// success-branch log upload by its anchor text and compare against that.
function findSuccessLogUploadIndex(source, anchor) {
  const anchorIdx = source.indexOf(anchor);
  return anchorIdx < 0 ? -1 : findIterationCallIndex(source, 'attachLogToGitHub', anchorIdx);
}

await runTest('lib/github/solve/watch.mjs posts summary BEFORE log per iteration (Issue #1761)', async () => {
  const fs = await import('fs');
  const watch = fs.readFileSync('./src/lib/github/solve/watch.mjs', 'utf-8');
  const summaryIdx = findIterationCallIndex(watch, 'maybeAttachWorkingSessionSummary');
  const logIdx = findSuccessLogUploadIndex(watch, 'Uploading auto-restart session log...');
  assertTrue(summaryIdx > 0, 'maybeAttachWorkingSessionSummary call should exist');
  assertTrue(logIdx > 0, 'success-branch attachLogToGitHub call should exist');
  assertTrue(summaryIdx < logIdx, `summary must appear before log in source order (summary@${summaryIdx} vs log@${logIdx})`);
});

await runTest('lib/github/merge/auto-merge.mjs posts summary BEFORE log per iteration (Issue #1761)', async () => {
  const fs = await import('fs');
  const autoMerge = fs.readFileSync('./src/lib/github/merge/auto-merge.mjs', 'utf-8');
  const summaryIdx = findIterationCallIndex(autoMerge, 'maybeAttachWorkingSessionSummary');
  const logIdx = findSuccessLogUploadIndex(autoMerge, 'Uploading session log...');
  assertTrue(summaryIdx > 0, 'maybeAttachWorkingSessionSummary call should exist');
  assertTrue(logIdx > 0, 'success-branch attachLogToGitHub call should exist');
  assertTrue(summaryIdx < logIdx, `summary must appear before log in source order (summary@${summaryIdx} vs log@${logIdx})`);
});

await runTest('solve.mjs (top-level) posts summary BEFORE log (Issue #1761 reference)', async () => {
  const fs = await import('fs');
  const solveMjs = fs.readFileSync('./src/cli/solve.mjs', 'utf-8');
  const summaryIdx = findIterationCallIndex(solveMjs, 'maybeAttachWorkingSessionSummary');
  // On success solve.mjs uploads the log via verifyResults (which calls
  // attachLogToGitHub internally); the direct attachLogToGitHub calls earlier
  // in the file are failure/usage-limit paths that exit before the summary.
  const verifyIdx = findIterationCallIndex(solveMjs, 'verifyResults');
  assertTrue(summaryIdx > 0, 'maybeAttachWorkingSessionSummary call should exist in solve.mjs');
  assertTrue(verifyIdx > 0, 'verifyResults call should exist in solve.mjs');
  assertTrue(summaryIdx < verifyIdx, `summary must appear before verifyResults (log upload) in source order (summary@${summaryIdx} vs verifyResults@${verifyIdx})`);
});

// Issue #1728: Comment header rename — the user-facing header must be
// "Working session summary", but the function/flag names stay the same for
// backwards compatibility.
await runTest('attachSolutionSummary posts a "Working session summary" comment (Issue #1728)', async () => {
  const fs = await import('fs');
  const resultsLibSrc = fs.readFileSync('./src/lib/github/solve/results.mjs', 'utf-8');
  // Issue #1813 (commit 055a1a0ff): the header is now rendered from the shared
  // WORKING_SESSION_SUMMARY_MARKER constant instead of a string literal.
  const { WORKING_SESSION_SUMMARY_MARKER } = await import('../src/lib/github/comments/tool-comments.mjs');
  assertEqual(WORKING_SESSION_SUMMARY_MARKER, 'Working session summary', 'marker constant should be the header text');
  assertTrue(resultsLibSrc.includes('## ${toolComments.WORKING_SESSION_SUMMARY_MARKER}'), 'attachSolutionSummary should render the header from WORKING_SESSION_SUMMARY_MARKER');
  assertFalse(/^[^*/]*## Solution summary/m.test(resultsLibSrc), 'comment header should no longer say "Solution summary" outside comments');
});

// Issue #1813: The visible "Working session summary" header is not enough to
// prove a comment was posted by hive-mind; Codex can use the same heading in a
// real AI-authored comment. New automated comments use a hidden marker, and
// legacy automated comments are still detected by their standard footer.
await runTest('Working session summary detection requires automation evidence (Issues #1728, #1813)', async () => {
  const { TOOL_GENERATED_COMMENT_MARKERS, WORKING_SESSION_SUMMARY_MARKER, WORKING_SESSION_SUMMARY_AUTOMATION_MARKER, WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER, isToolGeneratedComment } = await import('../src/lib/github/comments/tool-comments.mjs');
  assertEqual(WORKING_SESSION_SUMMARY_MARKER, 'Working session summary', 'WORKING_SESSION_SUMMARY_MARKER constant should be the header text');
  assertFalse(TOOL_GENERATED_COMMENT_MARKERS.includes(WORKING_SESSION_SUMMARY_MARKER), 'visible header alone must not be in TOOL_GENERATED_COMMENT_MARKERS');
  assertTrue(TOOL_GENERATED_COMMENT_MARKERS.includes(WORKING_SESSION_SUMMARY_AUTOMATION_MARKER), 'hidden automation marker must be in TOOL_GENERATED_COMMENT_MARKERS');
  assertFalse(isToolGeneratedComment('## Working session summary\n\nresult body'), 'visible header alone should not look tool-generated');
  assertTrue(isToolGeneratedComment(`${WORKING_SESSION_SUMMARY_AUTOMATION_MARKER}\n## Working session summary\n\nresult body`), 'hidden marker should identify new automated summaries');
  assertTrue(isToolGeneratedComment(`## Working session summary\n\nresult body\n\n---\n*${WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER}*`), 'legacy automated footer should still identify old summaries');
});

// Issue #1625: Tool-generated comments should not count as AI-created comments
console.log('\n📋 Tool-Generated Comment Filter Tests (Issue #1625)\n');

await runTest('lib/github/solve/results.mjs exports isToolGeneratedComment helper', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  assertTrue(typeof resultsLib.isToolGeneratedComment === 'function', 'isToolGeneratedComment should be exported');
});

await runTest('lib/github/solve/results.mjs exports TOOL_GENERATED_COMMENT_MARKERS constant', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  assertTrue(Array.isArray(resultsLib.TOOL_GENERATED_COMMENT_MARKERS), 'TOOL_GENERATED_COMMENT_MARKERS should be an array');
  assertTrue(resultsLib.TOOL_GENERATED_COMMENT_MARKERS.length > 0, 'TOOL_GENERATED_COMMENT_MARKERS should not be empty');
});

await runTest('isToolGeneratedComment detects "AI Work Session Started" (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const sessionStarted = '🤖 **AI Work Session Started**\n\nStarting automated work session at 2026-04-17T17:38:40.995Z\n\nThe PR has been converted to draft mode while work is in progress.\n\n_This comment marks the beginning of an AI work session. Please wait for the session to finish, and provide your feedback._';
  assertTrue(isToolGeneratedComment(sessionStarted), 'Session start comment should be recognized as tool-generated');
});

await runTest('isToolGeneratedComment detects "Solution Draft Log" (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const solutionDraftLog = '## 🤖 Solution Draft Log\nThis log file contains the complete execution trace of the AI solution draft process.';
  assertTrue(isToolGeneratedComment(solutionDraftLog), 'Solution Draft Log comment should be recognized as tool-generated');
});

await runTest('isToolGeneratedComment detects "Auto-restart" (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const autoRestart = '## 🔄 Auto-restart 1/3\n\nDetected uncommitted changes from previous run.';
  assertTrue(isToolGeneratedComment(autoRestart), 'Auto-restart comment should be recognized as tool-generated');
});

await runTest('isToolGeneratedComment detects "Ready to merge" (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const readyToMerge = '## ✅ Ready to merge\n\nThis pull request is now ready to be merged.';
  assertTrue(isToolGeneratedComment(readyToMerge), 'Ready to merge comment should be recognized as tool-generated');
});

await runTest('isToolGeneratedComment returns false for real AI comments (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const aiComment = 'Follow-up pushed in commit 4c3c6016 after the latest owner feedback. The remaining issue was that the floor was a ColorRect.';
  assertFalse(isToolGeneratedComment(aiComment), 'Real AI comment should NOT be recognized as tool-generated');
});

await runTest('isToolGeneratedComment returns false for human comments (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  const humanComment = 'please fix the floor flash, it is still not working';
  assertFalse(isToolGeneratedComment(humanComment), 'Human comment should NOT be recognized as tool-generated');
});

await runTest('isToolGeneratedComment returns false for empty/null/non-string input (Issue #1625)', async () => {
  const { isToolGeneratedComment } = await import('../src/lib/github/solve/results.mjs');
  assertFalse(isToolGeneratedComment(''), 'Empty string should return false');
  assertFalse(isToolGeneratedComment(null), 'Null should return false');
  assertFalse(isToolGeneratedComment(undefined), 'Undefined should return false');
  assertFalse(isToolGeneratedComment(42), 'Number should return false');
  assertFalse(isToolGeneratedComment({}), 'Object should return false');
});

await runTest('TOOL_GENERATED_COMMENT_MARKERS covers all known session-related markers (Issue #1625)', async () => {
  const { TOOL_GENERATED_COMMENT_MARKERS } = await import('../src/lib/github/solve/results.mjs');
  const expectedMarkers = ['AI Work Session Started', 'AI Work Session Completed', 'AI Work Session Resumed', 'Solution Draft Log', 'Auto-restart', 'Ready to merge'];
  for (const marker of expectedMarkers) {
    assertTrue(TOOL_GENERATED_COMMENT_MARKERS.includes(marker), `TOOL_GENERATED_COMMENT_MARKERS should include "${marker}"`);
  }
});

// Issue #1625: Centralized marker module + in-memory tracking — the architectural
// refactor that ensures every comment solve.mjs posts is excluded from the
// AI-comment check, independent of whether the marker text happens to match.
console.log('\n📋 Centralized Marker Module Tests (Issue #1625)\n');

await runTest('lib/github/comments/tool-comments.mjs exports every named marker constant', async () => {
  const toolComments = await import('../src/lib/github/comments/tool-comments.mjs');
  const expectedNames = ['AI_WORK_SESSION_STARTED_MARKER', 'AI_WORK_SESSION_COMPLETED_MARKER', 'AI_WORK_SESSION_RESUMED_MARKER', 'AUTO_RESUME_ON_LIMIT_RESET_MARKER', 'AUTO_RESTART_ON_LIMIT_RESET_MARKER', 'SOLUTION_DRAFT_LOG_MARKER', 'AUTO_RESTART_MARKER', 'AUTO_RESTART_UNTIL_MERGEABLE_LOG_MARKER', 'READY_TO_MERGE_MARKER', 'AUTO_MERGED_MARKER', 'BILLING_LIMIT_MARKER', 'MAINTAINER_ACCESS_REQUEST_MARKER', 'LIVE_PROGRESS_SECTION_START_MARKER', 'LIVE_PROGRESS_SECTION_END_MARKER', 'SESSION_FORCE_KILLED_MARKER', 'REPOSITORY_INITIALIZATION_REQUIRED_MARKER', 'INTERACTIVE_SESSION_STARTED_MARKER', 'INTERACTIVE_SESSION_ENDED_MARKER', 'NOW_WORKING_SESSION_IS_ENDED_MARKER', 'SOLUTION_DRAFT_FAILED_MARKER', 'SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER', 'USAGE_LIMIT_REACHED_MARKER', 'WORKING_SESSION_SUMMARY_MARKER', 'WORKING_SESSION_SUMMARY_AUTOMATION_MARKER', 'WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER'];
  for (const name of expectedNames) {
    assertTrue(typeof toolComments[name] === 'string' && toolComments[name].length > 0, `${name} should be a non-empty string export`);
  }
});

await runTest('TOOL_GENERATED_COMMENT_MARKERS is derived from named constants (no orphaned literals)', async () => {
  const toolComments = await import('../src/lib/github/comments/tool-comments.mjs');
  const expectedInList = [toolComments.AI_WORK_SESSION_STARTED_MARKER, toolComments.AI_WORK_SESSION_COMPLETED_MARKER, toolComments.AI_WORK_SESSION_RESUMED_MARKER, toolComments.AUTO_RESUME_ON_LIMIT_RESET_MARKER, toolComments.AUTO_RESTART_ON_LIMIT_RESET_MARKER, toolComments.SOLUTION_DRAFT_LOG_MARKER, toolComments.AUTO_RESTART_MARKER, toolComments.READY_TO_MERGE_MARKER, toolComments.AUTO_MERGED_MARKER, toolComments.BILLING_LIMIT_MARKER, toolComments.MAINTAINER_ACCESS_REQUEST_MARKER, toolComments.LIVE_PROGRESS_SECTION_START_MARKER, toolComments.SESSION_FORCE_KILLED_MARKER, toolComments.REPOSITORY_INITIALIZATION_REQUIRED_MARKER, toolComments.INTERACTIVE_SESSION_STARTED_MARKER, toolComments.NOW_WORKING_SESSION_IS_ENDED_MARKER, toolComments.SOLUTION_DRAFT_FAILED_MARKER, toolComments.SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER, toolComments.USAGE_LIMIT_REACHED_MARKER, toolComments.WORKING_SESSION_SUMMARY_AUTOMATION_MARKER];
  for (const m of expectedInList) {
    assertTrue(toolComments.TOOL_GENERATED_COMMENT_MARKERS.includes(m), `TOOL_GENERATED_COMMENT_MARKERS should include "${m}" (via named constant)`);
  }
});

await runTest('SESSION_ENDING_MARKERS contains the two session-end markers', async () => {
  const toolComments = await import('../src/lib/github/comments/tool-comments.mjs');
  assertTrue(Array.isArray(toolComments.SESSION_ENDING_MARKERS), 'SESSION_ENDING_MARKERS should be an array');
  assertTrue(toolComments.SESSION_ENDING_MARKERS.includes(toolComments.NOW_WORKING_SESSION_IS_ENDED_MARKER), 'should include NOW_WORKING_SESSION_IS_ENDED_MARKER');
  assertTrue(toolComments.SESSION_ENDING_MARKERS.includes(toolComments.AI_WORK_SESSION_COMPLETED_MARKER), 'should include AI_WORK_SESSION_COMPLETED_MARKER');
});

await runTest('lib/github/solve/results.mjs re-exports markers from lib/github/comments/tool-comments.mjs (single source of truth)', async () => {
  const resultsLib = await import('../src/lib/github/solve/results.mjs');
  const toolComments = await import('../src/lib/github/comments/tool-comments.mjs');
  // The re-export should be reference-identical, not a copy.
  assertTrue(resultsLib.TOOL_GENERATED_COMMENT_MARKERS === toolComments.TOOL_GENERATED_COMMENT_MARKERS, 'TOOL_GENERATED_COMMENT_MARKERS should be the same array instance');
  assertTrue(resultsLib.isToolGeneratedComment === toolComments.isToolGeneratedComment, 'isToolGeneratedComment should be the same function');
});

console.log('\n📋 In-Memory Comment ID Tracking Tests (Issue #1625)\n');

await runTest('trackToolCommentId registers an ID and isToolTrackedCommentId finds it', async () => {
  const { trackToolCommentId, isToolTrackedCommentId, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  assertFalse(isToolTrackedCommentId(12345), 'ID should not be tracked before calling trackToolCommentId');
  trackToolCommentId(12345);
  assertTrue(isToolTrackedCommentId(12345), 'ID should be tracked after calling trackToolCommentId');
  assertTrue(isToolTrackedCommentId('12345'), 'string form of the same ID should also match');
});

await runTest('trackToolCommentId is a no-op for null/undefined', async () => {
  const { trackToolCommentId, isToolTrackedCommentId, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  trackToolCommentId(null);
  trackToolCommentId(undefined);
  assertFalse(isToolTrackedCommentId(null), 'null should not be tracked');
  assertFalse(isToolTrackedCommentId(undefined), 'undefined should not be tracked');
});

await runTest('getTrackedToolCommentIds returns an isolated snapshot', async () => {
  const { trackToolCommentId, getTrackedToolCommentIds, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  trackToolCommentId(111);
  trackToolCommentId(222);
  const snap = getTrackedToolCommentIds();
  assertTrue(snap instanceof Set, 'snapshot should be a Set');
  assertEqual(snap.size, 2, 'snapshot should have 2 entries');
  snap.add('999'); // mutate the snapshot
  assertFalse((await import('../src/lib/github/comments/tool-comments.mjs')).isToolTrackedCommentId(999), 'mutating the snapshot must not affect the real tracking set');
});

await runTest('resetTrackedToolCommentIds clears the set', async () => {
  const { trackToolCommentId, isToolTrackedCommentId, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  trackToolCommentId(77);
  resetTrackedToolCommentIds();
  assertFalse(isToolTrackedCommentId(77), 'ID should not be tracked after reset');
});

await runTest('postTrackedComment parses comment ID from gh api JSON response', async () => {
  const { postTrackedComment, isToolTrackedCommentId, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  // Build a minimal mock $ that records the command and returns a canned JSON body.
  const fakeResult = { code: 0, stdout: JSON.stringify({ id: 4270296598, body: 'hi' }), stderr: '' };
  const mock$ = (...args) => {
    // Support both $`...` and $({ input })`...` usage. We don't need to
    // inspect args; we just return the canned result.
    void args;
    const tagged = () => Promise.resolve(fakeResult);
    // When called as $({ input })`...`, the caller invokes the template
    // function it returns. When called as $`...` directly, tagged is the
    // template function itself. Handle both shapes.
    return Object.assign(tagged, Promise.resolve(fakeResult));
  };
  const { ok, commentId } = await postTrackedComment({ $: mock$, owner: 'o', repo: 'r', targetNumber: 1, body: 'test' });
  assertTrue(ok, 'postTrackedComment should succeed');
  assertEqual(commentId, '4270296598', 'comment ID should be extracted from JSON');
  assertTrue(isToolTrackedCommentId('4270296598'), 'posted comment ID should be in the tracking set');
});

await runTest('postTrackedComment reports failure when gh api returns non-zero exit', async () => {
  const { postTrackedComment, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  const fakeResult = { code: 1, stdout: '', stderr: 'boom' };
  const mock$ = (...args) => {
    void args;
    const tagged = () => Promise.resolve(fakeResult);
    return Object.assign(tagged, Promise.resolve(fakeResult));
  };
  const { ok, commentId, stderr } = await postTrackedComment({ $: mock$, owner: 'o', repo: 'r', targetNumber: 1, body: 'x' });
  assertFalse(ok, 'postTrackedComment should report failure');
  assertEqual(commentId, null, 'commentId should be null on failure');
  assertTrue(stderr.includes('boom'), 'stderr should be surfaced');
});

await runTest('postTrackedComment throws if $ helper is missing', async () => {
  const { postTrackedComment } = await import('../src/lib/github/comments/tool-comments.mjs');
  let threw = false;
  try {
    await postTrackedComment({ owner: 'o', repo: 'r', targetNumber: 1, body: 'x' });
  } catch (e) {
    threw = /requires a command-stream/.test(e.message);
  }
  assertTrue(threw, 'missing $ must throw a clear error');
});

// Issue #1631: command-stream's options bag uses `stdin`, not `input`. Passing
// `{ input: payload }` was silently ignored, so `gh api --input -` read the
// parent process stdin and posted an empty/malformed POST — GitHub's edge
// replied with HTTP 400 "Whoa there!". This test pins the option name so a
// future rename can't silently regress the same footgun.
await runTest('postTrackedComment passes body via stdin option to command-stream (Issue #1631)', async () => {
  const { postTrackedComment, resetTrackedToolCommentIds } = await import('../src/lib/github/comments/tool-comments.mjs');
  resetTrackedToolCommentIds();
  let capturedOptions = null;
  const fakeResult = { code: 0, stdout: JSON.stringify({ id: 1631001 }), stderr: '' };
  const mock$ = (...args) => {
    // When invoked as `$(options)` the first call receives the options bag
    // and must return the tagged-template function. When invoked as `$\`…\``
    // the first call receives the template strings array directly — we fall
    // through to returning the result.
    const first = args[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      capturedOptions = first;
      const tagged = () => Promise.resolve(fakeResult);
      return Object.assign(tagged, Promise.resolve(fakeResult));
    }
    const tagged = () => Promise.resolve(fakeResult);
    return Object.assign(tagged, Promise.resolve(fakeResult));
  };
  const body = 'hello world — multi-line\n\nbody';
  const { ok, commentId } = await postTrackedComment({ $: mock$, owner: 'o', repo: 'r', targetNumber: 1, body });
  assertTrue(ok, 'postTrackedComment should succeed');
  assertEqual(commentId, '1631001', 'comment ID should be extracted');
  assertTrue(capturedOptions !== null, 'command-stream options bag should have been captured');
  assertTrue(Object.prototype.hasOwnProperty.call(capturedOptions, 'stdin'), 'options bag must include `stdin` key (command-stream ignores `input`)');
  assertFalse(Object.prototype.hasOwnProperty.call(capturedOptions, 'input'), 'options bag must NOT use legacy `input` key (silently ignored by command-stream)');
  const expected = JSON.stringify({ body });
  assertEqual(capturedOptions.stdin, expected, 'stdin should contain JSON.stringify({body}) exactly');
  resetTrackedToolCommentIds();
});

await runTest('Cross-module: comment bodies posted at each site embed the centralized marker', async () => {
  // Spot-check by substring that each known posting site's literal body text
  // references the corresponding marker constant (not an ad-hoc string copy).
  const fs = await import('fs');
  const { SOLUTION_DRAFT_LOG_MARKER, USAGE_LIMIT_REACHED_MARKER, SOLUTION_DRAFT_FAILED_MARKER, NOW_WORKING_SESSION_IS_ENDED_MARKER, READY_TO_MERGE_MARKER, AUTO_MERGED_MARKER, AUTO_RESTART_MARKER, SESSION_FORCE_KILLED_MARKER, REPOSITORY_INITIALIZATION_REQUIRED_MARKER, INTERACTIVE_SESSION_STARTED_MARKER, MAINTAINER_ACCESS_REQUEST_MARKER } = await import('../src/lib/github/comments/tool-comments.mjs');
  const githubLib = fs.readFileSync('./src/lib/github/index.mjs', 'utf-8');
  assertTrue(githubLib.includes('SOLUTION_DRAFT_LOG_MARKER'), 'lib/github/index.mjs should reference SOLUTION_DRAFT_LOG_MARKER');
  assertTrue(githubLib.includes('USAGE_LIMIT_REACHED_MARKER'), 'lib/github/index.mjs should reference USAGE_LIMIT_REACHED_MARKER');
  assertTrue(githubLib.includes('SOLUTION_DRAFT_FAILED_MARKER'), 'lib/github/index.mjs should reference SOLUTION_DRAFT_FAILED_MARKER');
  assertTrue(githubLib.includes('NOW_WORKING_SESSION_IS_ENDED_MARKER'), 'lib/github/index.mjs should reference NOW_WORKING_SESSION_IS_ENDED_MARKER');
  assertFalse(githubLib.includes('Administrator-only CLI details'), 'issue failure log comments should not include stale admin-only boilerplate');
  const autoMerge = fs.readFileSync('./src/lib/github/merge/auto-merge.mjs', 'utf-8');
  // Issue #4082: the "Ready to merge" comment is posted from its own module.
  const readyComment = fs.readFileSync('./src/lib/github/merge/auto-merge-ready-comment.mjs', 'utf-8');
  assertTrue(readyComment.includes('READY_TO_MERGE_MARKER'), 'lib/github/merge/auto-merge-ready-comment.mjs should reference READY_TO_MERGE_MARKER');
  assertTrue(autoMerge.includes('postReadyStatusComment'), 'lib/github/merge/auto-merge.mjs should post the ready comment through lib/github/merge/auto-merge-ready-comment.mjs');
  assertTrue(autoMerge.includes('AUTO_MERGED_MARKER'), 'lib/github/merge/auto-merge.mjs should reference AUTO_MERGED_MARKER');
  const watch = fs.readFileSync('./src/lib/github/solve/watch.mjs', 'utf-8');
  assertTrue(watch.includes('buildUncommittedChangesRestartComment'), 'lib/github/solve/watch.mjs should post the shared auto-restart comment');
  const exhaustion = fs.readFileSync('./src/lib/automation/auto-restart-exhaustion.mjs', 'utf-8');
  assertTrue(exhaustion.includes('AUTO_RESTART_MARKER'), 'lib/automation/auto-restart-exhaustion.mjs should reference AUTO_RESTART_MARKER');
  const forceKilled = fs.readFileSync('./src/lib/sessions/force-killed-comment.mjs', 'utf-8');
  assertTrue(forceKilled.includes('SESSION_FORCE_KILLED_MARKER'), 'lib/sessions/force-killed-comment.mjs should reference SESSION_FORCE_KILLED_MARKER');
  const emptyFork = fs.readFileSync('./src/lib/github/repositories/empty-fork.mjs', 'utf-8');
  assertTrue(emptyFork.includes('REPOSITORY_INITIALIZATION_REQUIRED_MARKER'), 'empty-fork.mjs should reference REPOSITORY_INITIALIZATION_REQUIRED_MARKER');
  for (const module of ['repo-setup', 'repository']) {
    const caller = fs.readFileSync('./src/lib/github/repositories/' + module + '.mjs', 'utf-8');
    assertTrue(caller.includes('await tryCommentOnIssueAboutEmptyRepo('), module + ' should use the shared first-commit request');
  }
  const interactive = fs.readFileSync('./src/lib/github/comments/interactive-mode.mjs', 'utf-8');
  assertTrue(interactive.includes('INTERACTIVE_SESSION_STARTED_MARKER'), 'lib/github/comments/interactive-mode.mjs should reference INTERACTIVE_SESSION_STARTED_MARKER');
  const githubLibContent = githubLib;
  assertTrue(githubLibContent.includes('MAINTAINER_ACCESS_REQUEST_MARKER') || githubLibContent.includes('Allow edits by maintainers'), 'lib/github/index.mjs should reference Allow edits by maintainers (direct or via marker)');
  // Ensure markers are non-empty strings (catches a silent typo that removes a constant)
  for (const m of [SOLUTION_DRAFT_LOG_MARKER, USAGE_LIMIT_REACHED_MARKER, SOLUTION_DRAFT_FAILED_MARKER, NOW_WORKING_SESSION_IS_ENDED_MARKER, READY_TO_MERGE_MARKER, AUTO_MERGED_MARKER, AUTO_RESTART_MARKER, SESSION_FORCE_KILLED_MARKER, REPOSITORY_INITIALIZATION_REQUIRED_MARKER, INTERACTIVE_SESSION_STARTED_MARKER, MAINTAINER_ACCESS_REQUEST_MARKER]) {
    assertTrue(typeof m === 'string' && m.length > 0, `marker constant should be non-empty string, got ${JSON.stringify(m)}`);
  }
});

await runTest('isToolGeneratedComment matches every newly added marker', async () => {
  const { isToolGeneratedComment, AUTO_MERGED_MARKER, BILLING_LIMIT_MARKER, MAINTAINER_ACCESS_REQUEST_MARKER, SESSION_FORCE_KILLED_MARKER, REPOSITORY_INITIALIZATION_REQUIRED_MARKER, LIVE_PROGRESS_SECTION_START_MARKER } = await import('../src/lib/github/comments/tool-comments.mjs');
  for (const marker of [AUTO_MERGED_MARKER, BILLING_LIMIT_MARKER, MAINTAINER_ACCESS_REQUEST_MARKER, SESSION_FORCE_KILLED_MARKER, REPOSITORY_INITIALIZATION_REQUIRED_MARKER, LIVE_PROGRESS_SECTION_START_MARKER]) {
    assertTrue(isToolGeneratedComment(`## 🤖 ${marker}\n\nsome content`), `isToolGeneratedComment should match "${marker}"`);
  }
});

// Print summary
console.log('\n================================================================================');
console.log(`Test Results for Solution Summary Attachment:`);
console.log(`  \x1b[32m✅ Passed: ${testsPassed}\x1b[0m`);
console.log(`  \x1b[31m❌ Failed: ${testsFailed}\x1b[0m`);
console.log(`  Total: ${testsPassed + testsFailed}`);
console.log('================================================================================\n');

if (testsFailed > 0) {
  process.exit(1);
}
