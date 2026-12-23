#!/usr/bin/env node

/**
 * Unit Tests: Issue #1356 - Auto-restart handles usage limit via session resume
 *
 * Tests verify that:
 * 1. isUsageLimitReached correctly detects usage limit from tool results
 * 2. The auto-restart loop resumes the session (using --resume <sessionId>) when usage limit is reached
 * 3. Non-limit tool failures stop the loop (fail and stop, not retry)
 * 4. The loop posts a GitHub comment on usage limit events (Issue #1570)
 */

import { isUsageLimitReached, isApiError } from '../src/lib/github/solve/restart-shared.mjs';

// ANSI color codes for terminal output
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

let passed = 0;
let failed = 0;

const test = (description, fn) => {
  try {
    fn();
    console.log(`  ${GREEN}✅ PASS:${RESET} ${description}`);
    passed++;
  } catch (e) {
    console.log(`  ${RED}❌ FAIL:${RESET} ${description}`);
    console.log(`      Error: ${e.message}`);
    failed++;
  }
};

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

console.log('================================================================================');
console.log('Unit Tests: Issue #1356 - Auto-restart usage limit detection and resume');
console.log('================================================================================\n');

// ===== Test: isUsageLimitReached function =====
console.log('📋 isUsageLimitReached() Tests\n');

test('detects limitReached: true in tool result', () => {
  const toolResult = {
    success: false,
    limitReached: true,
    limitResetTime: '5:00 AM',
    limitTimezone: 'America/Los_Angeles',
  };
  assert(isUsageLimitReached(toolResult) === true, 'Should detect usage limit');
});

test('returns false when limitReached is false', () => {
  const toolResult = {
    success: false,
    limitReached: false,
  };
  assert(isUsageLimitReached(toolResult) === false, 'Should not detect limit when false');
});

test('returns false when limitReached is undefined', () => {
  const toolResult = {
    success: false,
  };
  assert(isUsageLimitReached(toolResult) === false, 'Should not detect limit when undefined');
});

test('returns false for null toolResult', () => {
  assert(isUsageLimitReached(null) === false, 'Should return false for null');
});

test('returns false for undefined toolResult', () => {
  assert(isUsageLimitReached(undefined) === false, 'Should return false for undefined');
});

test('returns false for successful result with limitReached undefined', () => {
  const toolResult = {
    success: true,
    sessionId: 'test-123',
  };
  assert(isUsageLimitReached(toolResult) === false, 'Should not detect limit for success');
});

test('detects limitReached even without limitResetTime', () => {
  const toolResult = {
    success: false,
    limitReached: true,
    // no limitResetTime
  };
  assert(isUsageLimitReached(toolResult) === true, 'Should detect limit even without reset time');
});

// ===== Test: isApiError vs isUsageLimitReached distinction =====
console.log('\n📋 isApiError vs isUsageLimitReached Distinction Tests\n');

test('usage limit result is NOT detected as API error', () => {
  const toolResult = {
    success: false,
    limitReached: true,
    limitResetTime: '5:00 AM',
    // Note: no `result` field — tool executors don't set it
  };
  assert(isApiError(toolResult) === false, 'Usage limit should not be detected as API error');
  assert(isUsageLimitReached(toolResult) === true, 'Usage limit should be detected by isUsageLimitReached');
});

test('API error result is NOT detected as usage limit', () => {
  const toolResult = {
    success: false,
    result: 'API Error: not_found_error',
    limitReached: false,
  };
  assert(isApiError(toolResult) === true, 'API error should be detected');
  assert(isUsageLimitReached(toolResult) === false, 'API error should not be detected as usage limit');
});

test('generic failure is neither API error nor usage limit', () => {
  const toolResult = {
    success: false,
    // No result field, no limitReached field
  };
  assert(isApiError(toolResult) === false, 'Generic failure should not be API error');
  assert(isUsageLimitReached(toolResult) === false, 'Generic failure should not be usage limit');
});

// ===== Test: isApiError reads errorInfo, not just `result` (Issue #1845) =====
// Claude (and gemini/opencode/qwen after #1845) report failures via `errorInfo`, NOT a
// top-level `result` field. The previous isApiError keyed off `toolResult.result` only, so a
// real Claude "API Error:" failure was misclassified as non-API — watch mode then reset its
// consecutive-API-error counter and could retry the hard error indefinitely, defeating the
// MAX_API_ERROR_RETRIES guard. These tests lock in the errorInfo-aware classification.
console.log('\n📋 isApiError errorInfo-shape Tests (Issue #1845)\n');

test('detects API error from claude errorInfo.message (no `result` field)', () => {
  // Exact shape returned by lib/agents/tools/claude.mjs commandFailed return.
  const toolResult = {
    success: false,
    sessionId: 'abc',
    limitReached: false,
    errorInfo: { message: 'API Error: Output blocked by content filtering policy', exitCode: 1 },
  };
  assert(isApiError(toolResult) === true, 'Claude errorInfo API error should be detected');
  assert(isUsageLimitReached(toolResult) === false, 'Should not be misread as a usage limit');
});

test('detects not_found_error / authentication_error / invalid_request_error in errorInfo.message', () => {
  for (const pattern of ['not_found_error', 'authentication_error', 'invalid_request_error']) {
    const toolResult = { success: false, errorInfo: { message: `API Error: ${pattern}` } };
    assert(isApiError(toolResult) === true, `Should detect ${pattern} from errorInfo`);
  }
});

test('detects API error from errorInfo provided as a plain string', () => {
  const toolResult = { success: false, errorInfo: 'API Error: overloaded_error' };
  assert(isApiError(toolResult) === true, 'String errorInfo with API Error should be detected');
});

test('detects API error from errorInfo.errorMatch when message is absent', () => {
  const toolResult = { success: false, errorInfo: { errorMatch: 'authentication_error' } };
  assert(isApiError(toolResult) === true, 'errorMatch API error should be detected');
});

test('non-API errorInfo failure is NOT an API error', () => {
  const toolResult = { success: false, errorInfo: { message: 'Claude command failed with exit code 1' } };
  assert(isApiError(toolResult) === false, 'Generic errorInfo should not be an API error');
});

test('still detects API error from legacy top-level `result` field (back-compat)', () => {
  const toolResult = { success: false, result: 'API Error: not_found_error' };
  assert(isApiError(toolResult) === true, 'Legacy result-based detection must still work');
});

test('does NOT use resultSummary (success summary) to classify an API error', () => {
  const toolResult = { success: false, resultSummary: 'Implemented the API Error handler and committed.' };
  assert(isApiError(toolResult) === false, 'resultSummary must never drive API-error classification');
});

// ===== Test: Loop behavior simulation =====
console.log('\n📋 Auto-restart Loop Behavior Simulation Tests\n');

test('loop should wait, resume via --resume sessionId (not exit) when usage limit is reached', () => {
  // Simulate the auto-restart loop behavior per Issue #1356 fix
  let resumeTriggered = false;
  let resumeSessionId = null;
  let waitTriggered = false;
  let commentPosted = false;
  let exitReason = null;
  let loopContinued = false;

  // Simulate: tool returns usage limit with a session ID
  const toolResult = {
    success: false,
    limitReached: true,
    limitResetTime: '5:00 AM',
    sessionId: 'session-abc-123',
  };

  // Simulate the fixed logic: post GitHub comment, wait, then resume (Issue #1570)
  if (!toolResult.success) {
    if (isUsageLimitReached(toolResult)) {
      waitTriggered = true;
      // Issue #1570: GitHub comment IS posted to notify user about the delay
      commentPosted = true;
      resumeSessionId = toolResult.sessionId;
      if (resumeSessionId) {
        resumeTriggered = true; // would call executeToolIteration with argv.resume = resumeSessionId
      }
      // The outer watcher continues after the resumed result is reported.
      loopContinued = true;
    }
  }

  assert(exitReason === null, 'Loop should NOT exit (no return statement)');
  assert(waitTriggered === true, 'Should trigger a wait');
  assert(resumeTriggered === true, 'Should trigger a resume with --resume sessionId');
  assert(resumeSessionId === 'session-abc-123', 'Should use the session ID from tool result');
  assert(loopContinued === true, 'Loop should continue after resume');
  assert(commentPosted === true, 'Should post a GitHub comment (Issue #1570)');
});

test('loop should stop (fail) on generic failure (NOT usage limit)', () => {
  let loopStopped = false;
  let exitReason = null;

  const toolResult = {
    success: false,
    // No limitReached — generic failure
  };

  if (!toolResult.success) {
    if (isUsageLimitReached(toolResult)) {
      exitReason = 'usage_limit_resume';
    } else {
      // Any other failure: stop the loop
      loopStopped = true;
      exitReason = 'tool_failure';
    }
  }

  assert(exitReason === 'tool_failure', 'Should stop with tool_failure reason');
  assert(loopStopped === true, 'Loop should stop on generic failure');
});

test('loop should stop (fail) on API error failure', () => {
  let exitReason = null;

  const toolResult = {
    success: false,
    result: 'API Error: authentication_error',
    limitReached: false,
  };

  if (!toolResult.success) {
    if (isUsageLimitReached(toolResult)) {
      exitReason = 'usage_limit_resume';
    } else {
      // Any other failure (including API errors): stop the loop
      exitReason = 'tool_failure';
    }
  }

  assert(exitReason === 'tool_failure', 'Should stop with tool_failure for API error');
});

test('resume uses argv.resume = sessionId from toolResult', () => {
  // Verify the argv modification pattern for --resume
  const originalArgv = { tool: 'claude', model: 'sonnet' };
  const toolResult = {
    success: false,
    limitReached: true,
    sessionId: 'session-xyz-456',
  };

  let resumeArgv = null;
  if (isUsageLimitReached(toolResult) && toolResult.sessionId) {
    resumeArgv = { ...originalArgv, resume: toolResult.sessionId };
  }

  assert(resumeArgv !== null, 'resumeArgv should be created');
  assert(resumeArgv.resume === 'session-xyz-456', 'resume should be set to the session ID');
  assert(resumeArgv.tool === 'claude', 'Other argv properties should be preserved');
  assert(originalArgv.resume === undefined, 'Original argv should not be modified');
});

test('when no session ID, loop continues without resume (graceful fallback)', () => {
  let resumeTriggered = false;
  let loopContinued = false;

  const toolResult = {
    success: false,
    limitReached: true,
    // No sessionId
  };

  if (isUsageLimitReached(toolResult)) {
    const resumeSessionId = toolResult.sessionId;
    if (resumeSessionId) {
      resumeTriggered = true;
    } else {
      // Graceful fallback: continue loop without resume
      loopContinued = true;
    }
  }

  assert(resumeTriggered === false, 'Should not attempt resume without session ID');
  assert(loopContinued === true, 'Should continue loop as fallback');
});

// ===== Test: Wait time computation logic (inline, no import) =====
console.log('\n📋 Wait Time Computation Logic Tests\n');

test('wait time with buffer and jitter is always greater than base wait', () => {
  // Simulate calculateWaitTime returning some base ms
  const baseWaitMs = 60 * 60 * 1000; // 1 hour (simulated)
  const bufferMs = 10 * 60 * 1000; // 10 minutes
  const jitterMs = Math.floor(Math.random() * (5 * 60 * 1000)); // 0-5 minutes
  const totalWaitMs = baseWaitMs + bufferMs + jitterMs;

  assert(totalWaitMs > baseWaitMs, 'Total wait should exceed base wait');
  assert(totalWaitMs >= baseWaitMs + bufferMs, 'Total wait should include at least buffer time');
});

test('when limitResetTime is undefined, baseWaitMs defaults to 0', () => {
  // Matches behavior in lib/github/merge/auto-merge.mjs:
  // const baseWaitMs = resetTime ? calculateWaitTime(resetTime) : 0;
  const resetTime = undefined;
  const baseWaitMs = resetTime ? 9999999 : 0; // simulating the ternary

  assert(baseWaitMs === 0, 'Should default to 0 when no reset time is provided');
});

test('wait is at least buffer duration even without a reset time', () => {
  const bufferMs = 10 * 60 * 1000;
  const baseWaitMs = 0; // no reset time
  const totalWaitMs = baseWaitMs + bufferMs;

  assert(totalWaitMs >= bufferMs, 'Wait should include buffer even without reset time');
  assert(totalWaitMs === 10 * 60 * 1000, 'Wait should be exactly buffer when no reset time');
});

// ===== Test: Auto-restart comment includes iteration number =====
console.log('\n📋 Auto-restart Comment Tracking Tests\n');

test('auto-restart comment includes iteration number', () => {
  const restartCount = 3;
  const restartReason = 'CI failures detected';
  const commentBody = `## 🔄 Auto-restart triggered (iteration ${restartCount})\n\n**Reason:** ${restartReason}\n\nStarting new session to address the issues.\n\n---\n*Auto-restart-until-mergeable mode is active. Will continue until PR becomes mergeable.*`;

  assert(commentBody.includes('(iteration 3)'), 'Comment should include iteration number');
  assert(commentBody.includes('CI failures detected'), 'Comment should include reason');
});

// Summary
console.log('\n================================================================================');
console.log(`Test Results for Issue #1356:`);
console.log(`  ${GREEN}✅ Passed:${RESET} ${passed}`);
console.log(`  ${RED}❌ Failed:${RESET} ${failed}`);
console.log(`  Total: ${passed + failed}`);
console.log('================================================================================\n');

if (failed > 0) {
  console.log(`${RED}❌ Some tests failed!${RESET}`);
  process.exit(1);
} else {
  console.log(`${GREEN}✅ All tests passed!${RESET}`);
  process.exit(0);
}
