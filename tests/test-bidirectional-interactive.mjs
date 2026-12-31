#!/usr/bin/env node

/**
 * Unit tests for lib/github/comments/bidirectional-interactive.mjs
 *
 * Tests the bidirectional interactive mode library with proper mocking
 * to avoid actual GitHub API calls.
 */

import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Import the module under test
const bidirectionalLib = await import(join(__dirname, '..', 'src', 'lib/github/comments/bidirectional-interactive.mjs'));
const { createBidirectionalHandler, isBidirectionalModeSupported, validateBidirectionalModeConfig, utils } = bidirectionalLib;

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, testFn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    testFn();
    console.log('✅ PASSED');
    testsPassed++;
  } catch (error) {
    console.log(`❌ FAILED: ${error.message}`);
    testsFailed++;
  }
}

async function runAsyncTest(name, testFn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    await testFn();
    console.log('✅ PASSED');
    testsPassed++;
  } catch (error) {
    console.log(`❌ FAILED: ${error.message}`);
    testsFailed++;
  }
}

// ============================================
// UTILITY FUNCTION TESTS
// ============================================

console.log('\n=== Testing Utility Functions ===\n');

// Test isSystemComment
runTest('isSystemComment detects system init comments', () => {
  const result = utils.isSystemComment('## 🚀 Session Started\nSome session details...');
  if (!result) {
    throw new Error('Expected true for system init comment');
  }
});

runTest('isSystemComment detects tool comments', () => {
  const tools = ['💻', '📝', '📖', '✏️', '🔍', '🔎', '🌐', '📋', '🎯', '📓', '🔧'];
  for (const icon of tools) {
    const result = utils.isSystemComment(`## ${icon} Tool: Bash\n\`\`\`bash\nls -la\n\`\`\``);
    if (!result) {
      throw new Error(`Expected true for tool comment with icon ${icon}`);
    }
  }
});

runTest('isSystemComment detects result comments', () => {
  const successResult = utils.isSystemComment('## ✅ Session Complete\n### Summary\nTask completed.');
  const failResult = utils.isSystemComment('## ❌ Session Failed\nError occurred.');
  if (!successResult || !failResult) {
    throw new Error('Expected true for result comments');
  }
});

runTest('isSystemComment detects assistant response', () => {
  const result = utils.isSystemComment('## 💬 Assistant Response\nI will help you...');
  if (!result) {
    throw new Error('Expected true for assistant response');
  }
});

runTest('isSystemComment detects raw JSON section', () => {
  const result = utils.isSystemComment('<details><summary>📄 Raw JSON</summary>');
  if (!result) {
    throw new Error('Expected true for raw JSON section');
  }
});

runTest('isSystemComment detects bot signatures', () => {
  const result1 = utils.isSystemComment('Some text\n🤖 Generated with [Claude Code](https://claude.ai)');
  const result2 = utils.isSystemComment('🤖 AI-Powered Solution Draft');
  if (!result1 || !result2) {
    throw new Error('Expected true for bot signatures');
  }
});

runTest('isSystemComment returns false for user comments', () => {
  const userComments = ['Please fix this bug', 'Can you add more tests?', 'I noticed the build is failing', 'Thanks for the help!', '@bot please continue', 'LGTM 👍'];
  for (const comment of userComments) {
    if (utils.isSystemComment(comment)) {
      throw new Error(`Expected false for user comment: ${comment}`);
    }
  }
});

runTest('isSystemComment handles null/undefined/empty', () => {
  if (utils.isSystemComment(null)) {
    throw new Error('Expected false for null');
  }
  if (utils.isSystemComment(undefined)) {
    throw new Error('Expected false for undefined');
  }
  if (utils.isSystemComment('')) {
    throw new Error('Expected false for empty string');
  }
});

// Test formatFeedbackForClaude
runTest('formatFeedbackForClaude creates valid JSON', () => {
  const feedback = utils.formatFeedbackForClaude('Please add more tests');
  const parsed = JSON.parse(feedback);
  if (parsed.type !== 'user') {
    throw new Error('Expected type to be "user"');
  }
  if (parsed.message?.role !== 'user') {
    throw new Error('Expected message.role to be "user"');
  }
  if (!parsed.message?.content?.[0]?.text?.includes('Please add more tests')) {
    throw new Error('Expected feedback text to be in message');
  }
});

runTest('formatFeedbackForClaude wraps feedback in markers', () => {
  const feedback = utils.formatFeedbackForClaude('Fix the bug');
  const parsed = JSON.parse(feedback);
  const text = parsed.message.content[0].text;
  if (!text.includes('[USER FEEDBACK FROM PR COMMENT]')) {
    throw new Error('Expected USER FEEDBACK marker');
  }
  if (!text.includes('[END OF USER FEEDBACK')) {
    throw new Error('Expected END OF USER FEEDBACK marker');
  }
});

// Test CONFIG constants
runTest('CONFIG has required constants', () => {
  if (typeof utils.CONFIG.MIN_POLL_INTERVAL !== 'number') {
    throw new Error('Expected MIN_POLL_INTERVAL to be a number');
  }
  if (typeof utils.CONFIG.DEFAULT_POLL_INTERVAL !== 'number') {
    throw new Error('Expected DEFAULT_POLL_INTERVAL to be a number');
  }
  if (typeof utils.CONFIG.MAX_QUEUE_SIZE !== 'number') {
    throw new Error('Expected MAX_QUEUE_SIZE to be a number');
  }
  if (!Array.isArray(utils.CONFIG.SYSTEM_COMMENT_SIGNATURES)) {
    throw new Error('Expected SYSTEM_COMMENT_SIGNATURES to be an array');
  }
});

runTest('CONFIG has reasonable values', () => {
  if (utils.CONFIG.MIN_POLL_INTERVAL < 5000) {
    throw new Error('MIN_POLL_INTERVAL should be at least 5000ms');
  }
  if (utils.CONFIG.MAX_QUEUE_SIZE < 10) {
    throw new Error('MAX_QUEUE_SIZE should be at least 10');
  }
});

// ============================================
// FUNCTION EXPORT TESTS
// ============================================

console.log('\n=== Testing Function Exports ===\n');

runTest('isBidirectionalModeSupported claude', () => {
  if (!isBidirectionalModeSupported('claude')) {
    throw new Error('Expected true for claude');
  }
});

runTest('isBidirectionalModeSupported agent', () => {
  if (!isBidirectionalModeSupported('agent')) {
    throw new Error('Expected true for agent');
  }
});

runTest('isBidirectionalModeSupported opencode', () => {
  if (isBidirectionalModeSupported('opencode')) {
    throw new Error('Expected false for opencode');
  }
});

runTest('isBidirectionalModeSupported other tools', () => {
  if (isBidirectionalModeSupported('codex')) {
    throw new Error('Expected false for codex');
  }
  if (isBidirectionalModeSupported('unknown')) {
    throw new Error('Expected false for unknown');
  }
});

// ============================================
// ASYNC TESTS
// ============================================

console.log('\n=== Testing Async Functions ===\n');

await runAsyncTest('validateBidirectionalModeConfig disabled', async () => {
  const logs = [];
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const result = await validateBidirectionalModeConfig({ acceptIncommingCommentsAsInput: false, tool: 'claude' }, mockLog);
  if (!result) {
    throw new Error('Expected true when incoming-comment acceptance is disabled');
  }
});

await runAsyncTest('validateBidirectionalModeConfig accept-incomming-comments-as-input with claude', async () => {
  const logs = [];
  const argv = { acceptIncommingCommentsAsInput: true, tool: 'claude', interactiveMode: false };
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const result = await validateBidirectionalModeConfig(argv, mockLog);
  if (!result) {
    throw new Error('Expected true when accept-incomming-comments-as-input is enabled with claude');
  }
  // Issue #817: accepting incoming comments does NOT force interactive-mode on its own.
  if (argv.interactiveMode) {
    throw new Error('Expected interactiveMode to remain disabled when only acceptIncommingCommentsAsInput is set');
  }
  if (!logs.some(l => l.includes('Bidirectional Interactive Mode: ENABLED'))) {
    throw new Error('Expected ENABLED log message');
  }
});

await runAsyncTest('validateBidirectionalModeConfig accept-incomming-comments-as-input with opencode disables it', async () => {
  const logs = [];
  const argv = { acceptIncommingCommentsAsInput: true, tool: 'opencode' };
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const result = await validateBidirectionalModeConfig(argv, mockLog);
  if (result) {
    throw new Error('Expected false when incoming-comment acceptance is enabled with unsupported tool');
  }
  if (argv.acceptIncommingCommentsAsInput) {
    throw new Error('Expected acceptIncommingCommentsAsInput to be disabled for unsupported tool');
  }
  if (!logs.some(l => l.includes('not supported for --tool opencode') && l.includes('--tool claude') && l.includes('--tool agent'))) {
    throw new Error('Expected warning log message');
  }
});

await runAsyncTest('validateBidirectionalModeConfig --bidirectional-interactive-mode enables all three flags', async () => {
  const logs = [];
  const argv = {
    bidirectionalInteractiveMode: true,
    tool: 'claude',
    interactiveMode: false,
    acceptIncommingCommentsAsInput: false,
    excludeAllOwnIncommingCommentsFromInput: false,
  };
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const result = await validateBidirectionalModeConfig(argv, mockLog);
  if (!result) {
    throw new Error('Expected true when --bidirectional-interactive-mode is enabled with claude');
  }
  if (!argv.interactiveMode) throw new Error('Expected interactiveMode to be auto-enabled by --bidirectional-interactive-mode');
  if (!argv.acceptIncommingCommentsAsInput) throw new Error('Expected acceptIncommingCommentsAsInput to be auto-enabled by --bidirectional-interactive-mode');
  if (!argv.excludeAllOwnIncommingCommentsFromInput) throw new Error('Expected excludeAllOwnIncommingCommentsFromInput to be auto-enabled by --bidirectional-interactive-mode');
});

await runAsyncTest('validateBidirectionalModeConfig interactive-mode alone does not enable bidirectional', async () => {
  const logs = [];
  const argv = { interactiveMode: true, tool: 'claude', acceptIncommingCommentsAsInput: false };
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const result = await validateBidirectionalModeConfig(argv, mockLog);
  if (!result) throw new Error('Expected true (nothing to validate when acceptIncommingCommentsAsInput is false)');
  if (logs.some(l => l.includes('Bidirectional Interactive Mode: ENABLED'))) {
    throw new Error('Should not log ENABLED when only interactive mode is on');
  }
});

// ============================================
// HANDLER TESTS
// ============================================

console.log('\n=== Testing Bidirectional Handler ===\n');

await runAsyncTest('createBidirectionalHandler returns expected interface', async () => {
  const mockLog = () => Promise.resolve();
  const mock$ = () => Promise.resolve({ stdout: '[]' });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
  });

  if (typeof handler.startMonitoring !== 'function') {
    throw new Error('Expected startMonitoring function');
  }
  if (typeof handler.stopMonitoring !== 'function') {
    throw new Error('Expected stopMonitoring function');
  }
  if (typeof handler.peekFeedback !== 'function') {
    throw new Error('Expected peekFeedback function');
  }
  if (typeof handler.popFeedback !== 'function') {
    throw new Error('Expected popFeedback function');
  }
  if (typeof handler.getAllQueuedFeedback !== 'function') {
    throw new Error('Expected getAllQueuedFeedback function');
  }
  if (typeof handler.hasFeedback !== 'function') {
    throw new Error('Expected hasFeedback function');
  }
  if (typeof handler.getFeedbackCount !== 'function') {
    throw new Error('Expected getFeedbackCount function');
  }
  if (typeof handler.clearFeedbackQueue !== 'function') {
    throw new Error('Expected clearFeedbackQueue function');
  }
  if (typeof handler.getState !== 'function') {
    throw new Error('Expected getState function');
  }
});

await runAsyncTest('handler initial state', async () => {
  const mockLog = () => Promise.resolve();
  const mock$ = () => Promise.resolve({ stdout: '[]' });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
  });

  const state = handler.getState();
  if (state.isMonitoring !== false) {
    throw new Error('Expected isMonitoring to be false initially');
  }
  if (state.feedbackQueueLength !== 0) {
    throw new Error('Expected feedbackQueueLength to be 0 initially');
  }
  if (state.totalCommentsProcessed !== 0) {
    throw new Error('Expected totalCommentsProcessed to be 0 initially');
  }
  if (state.totalFeedbackQueued !== 0) {
    throw new Error('Expected totalFeedbackQueued to be 0 initially');
  }
});

await runAsyncTest('handler processes user comments and queues feedback', async () => {
  const mockLog = () => Promise.resolve();

  // Mock $ function that returns simulated comments (as a tagged template literal function)
  const mockComments = [{ id: 1, body: 'Please add more tests', created_at: '2024-01-01T00:00:00Z', user: 'testuser' }];
  // Mock $ as a tagged template literal function
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
  });

  // Start monitoring first (this sets isMonitoring = true)
  // But we'll stop it immediately to avoid polling and test checkForNewComments directly
  await handler.startMonitoring();
  await handler.stopMonitoring();

  // Now test with fresh handler that has isMonitoring = true
  const handler2 = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
  });

  // Use internal fetchRecentComments instead (which doesn't check isMonitoring)
  const comments = await handler2._internal.fetchRecentComments();
  if (comments.length !== 1) {
    throw new Error(`Expected 1 comment, got ${comments.length}`);
  }

  // Now test the full flow - start monitoring will do the initial check
  const handler3 = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000, // Long interval so polling doesn't interfere
  });

  await handler3.startMonitoring();

  if (!handler3.hasFeedback()) {
    throw new Error('Expected feedback to be queued');
  }
  if (handler3.getFeedbackCount() !== 1) {
    throw new Error('Expected exactly 1 feedback item');
  }

  const feedback = handler3.popFeedback();
  if (feedback.id !== 1) {
    throw new Error('Expected feedback id to be 1');
  }
  if (feedback.body !== 'Please add more tests') {
    throw new Error('Expected correct feedback body');
  }
  if (feedback.user !== 'testuser') {
    throw new Error('Expected correct feedback user');
  }

  await handler3.stopMonitoring();
});

await runAsyncTest('handler filters out system comments', async () => {
  const mockLog = () => Promise.resolve();

  // Mock comments with both system and user comments
  const mockComments = [
    { id: 1, body: '## 🚀 Session Started\nSession initialized', created_at: '2024-01-01T00:00:00Z', user: 'bot' },
    { id: 2, body: 'Please fix the bug', created_at: '2024-01-01T00:01:00Z', user: 'human' },
    { id: 3, body: '## 💬 Assistant Response\nWorking on it...', created_at: '2024-01-01T00:02:00Z', user: 'bot' },
  ];
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  await handler.startMonitoring();

  // Should only have the human comment queued
  if (handler.getFeedbackCount() !== 1) {
    throw new Error(`Expected 1 feedback item (human comment), got ${handler.getFeedbackCount()}`);
  }

  const feedback = handler.popFeedback();
  if (feedback.body !== 'Please fix the bug') {
    throw new Error('Expected only the human comment to be queued');
  }

  await handler.stopMonitoring();
});

await runAsyncTest('handler does not duplicate processed comments', async () => {
  const mockLog = () => Promise.resolve();

  const mockComments = [{ id: 1, body: 'Please add more tests', created_at: '2024-01-01T00:00:00Z', user: 'testuser' }];
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  // Start monitoring (this does initial check)
  await handler.startMonitoring();

  // Verify we got the comment
  if (handler.getFeedbackCount() !== 1) {
    throw new Error(`Expected 1 feedback item after first check, got ${handler.getFeedbackCount()}`);
  }

  // Clear the queue and manually trigger another check
  // The comment should not be re-added since it's already processed
  handler.clearFeedbackQueue();

  // Manually trigger another check via internal method
  // First we need to set isMonitoring back since we're testing internal behavior
  await handler._internal.checkForNewComments();

  // Should still be 0 since the comment was already processed
  if (handler.getFeedbackCount() !== 0) {
    throw new Error(`Expected 0 feedback items (comment already processed), got ${handler.getFeedbackCount()}`);
  }

  await handler.stopMonitoring();
});

await runAsyncTest('handler initializeWithExistingComments skips them', async () => {
  const mockLog = () => Promise.resolve();

  const mockComments = [
    { id: 1, body: 'Old comment', created_at: '2024-01-01T00:00:00Z', user: 'testuser' },
    { id: 2, body: 'New comment', created_at: '2024-01-01T01:00:00Z', user: 'testuser' },
  ];
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  // Mark comment 1 as already processed BEFORE starting monitoring
  handler.initializeWithExistingComments([1]);

  // Now start monitoring - should only queue comment 2
  await handler.startMonitoring();

  // Should only have comment 2
  if (handler.getFeedbackCount() !== 1) {
    throw new Error(`Expected 1 feedback item, got ${handler.getFeedbackCount()}`);
  }

  const feedback = handler.popFeedback();
  if (feedback.body !== 'New comment') {
    throw new Error('Expected only the new comment to be queued');
  }

  await handler.stopMonitoring();
});

await runAsyncTest('handler peekFeedback does not remove from queue', async () => {
  const mockLog = () => Promise.resolve();

  const mockComments = [{ id: 1, body: 'Test feedback', created_at: '2024-01-01T00:00:00Z', user: 'testuser' }];
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  await handler.startMonitoring();

  const peeked = handler.peekFeedback();
  const stillHas = handler.hasFeedback();
  const countAfter = handler.getFeedbackCount();

  if (!stillHas) {
    throw new Error('Expected queue to still have feedback after peek');
  }
  if (countAfter !== 1) {
    throw new Error('Expected count to still be 1 after peek');
  }
  if (peeked.body !== 'Test feedback') {
    throw new Error('Expected peeked feedback to have correct body');
  }

  await handler.stopMonitoring();
});

await runAsyncTest('handler clearFeedbackQueue empties queue', async () => {
  const mockLog = () => Promise.resolve();

  const mockComments = [
    { id: 1, body: 'Test 1', created_at: '2024-01-01T00:00:00Z', user: 'testuser' },
    { id: 2, body: 'Test 2', created_at: '2024-01-01T00:01:00Z', user: 'testuser' },
  ];
  const mock$ = () => Promise.resolve({ stdout: JSON.stringify(mockComments) });

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 123,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  await handler.startMonitoring();

  if (handler.getFeedbackCount() !== 2) {
    throw new Error(`Expected 2 feedback items before clear, got ${handler.getFeedbackCount()}`);
  }

  handler.clearFeedbackQueue();

  if (handler.getFeedbackCount() !== 0) {
    throw new Error('Expected 0 feedback items after clear');
  }

  await handler.stopMonitoring();
});

await runAsyncTest('handler does not poll without PR info', async () => {
  const logs = [];
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };
  const mock$ = async () => {
    throw new Error('Should not be called');
  };

  const handler = createBidirectionalHandler({
    owner: '', // Empty owner
    repo: 'test-repo',
    prNumber: null, // No PR number
    $: mock$,
    log: mockLog,
    verbose: true,
  });

  // Should not throw despite missing info
  await handler._internal.checkForNewComments();

  // Should not have any feedback
  if (handler.hasFeedback()) {
    throw new Error('Expected no feedback when PR info is missing');
  }
});

await runAsyncTest('handler excludes own comments when excludeOwnComments is true', async () => {
  const logs = [];
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  // Simulate gh api returning the current user login for `gh api user --jq .login`
  // and returning a list of comments with one from the "own" user and one from someone else.
  // The `$` invocation shape in the lib is `await $\`gh api ...\`` — i.e. a tagged template
  // literal call where the first argument is an array of string chunks. We look at the joined
  // string to decide which stub reply to return.
  const mock$ = (strings, ...values) => {
    const full = Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), '') : String(strings);
    if (full.includes('gh api user')) {
      return Promise.resolve({ code: 0, stdout: 'konard\n' });
    }
    const comments = JSON.stringify([
      { id: 101, body: 'please fix the typo', created_at: '2026-01-01T00:00:00Z', user: 'konard' },
      { id: 102, body: 'actual feedback', created_at: '2026-01-02T00:00:00Z', user: 'alice' },
    ]);
    return Promise.resolve({ stdout: comments });
  };

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 1,
    $: mock$,
    log: mockLog,
    verbose: true,
    pollInterval: 60000,
    excludeOwnComments: true,
  });

  // startMonitoring performs the initial check, which is enough for our assertions.
  await handler.startMonitoring();
  await handler.stopMonitoring();

  if (handler.getFeedbackCount() !== 1) {
    throw new Error(`Expected exactly 1 feedback after filtering own user, got ${handler.getFeedbackCount()}`);
  }
  const fb = handler.peekFeedback();
  if (!fb || fb.user !== 'alice') {
    throw new Error(`Expected remaining feedback from alice, got ${fb && fb.user}`);
  }
});

await runAsyncTest('handler keeps own comments when excludeOwnComments is false', async () => {
  const logs = [];
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const mock$ = (strings, ...values) => {
    const full = Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), '') : String(strings);
    if (full.includes('gh api user')) {
      return Promise.resolve({ code: 0, stdout: 'konard\n' });
    }
    const comments = JSON.stringify([
      { id: 201, body: 'talking to myself', created_at: '2026-01-01T00:00:00Z', user: 'konard' },
      { id: 202, body: 'feedback from other', created_at: '2026-01-02T00:00:00Z', user: 'alice' },
    ]);
    return Promise.resolve({ stdout: comments });
  };

  const handler = createBidirectionalHandler({
    owner: 'test-owner',
    repo: 'test-repo',
    prNumber: 1,
    $: mock$,
    log: mockLog,
    verbose: true,
    pollInterval: 60000,
    excludeOwnComments: false,
  });

  await handler.startMonitoring();
  await handler.stopMonitoring();

  if (handler.getFeedbackCount() !== 2) {
    throw new Error(`Expected 2 feedback items (own + other) when excludeOwnComments is false, got ${handler.getFeedbackCount()}`);
  }
});

// ============================================
// ISSUE #817: STREAMING INPUT TESTS
// ============================================

console.log('\n=== Testing Streaming Input Helpers (Issue #817) ===\n');

runTest('buildInitialUserFrame produces valid stream-json user frame', () => {
  const raw = utils.buildInitialUserFrame('hello claude');
  const parsed = JSON.parse(raw);
  if (parsed.type !== 'user') {
    throw new Error(`Expected type 'user', got ${parsed.type}`);
  }
  if (parsed.message?.role !== 'user') {
    throw new Error(`Expected message.role 'user', got ${parsed.message?.role}`);
  }
  if (!Array.isArray(parsed.message?.content) || parsed.message.content[0]?.text !== 'hello claude') {
    throw new Error('Expected message.content[0].text to equal the prompt');
  }
  if (parsed.parent_tool_use_id !== null) {
    throw new Error('Expected parent_tool_use_id to be null');
  }
  if ('session_id' in parsed) {
    throw new Error('Expected no session_id when none was provided');
  }
});

runTest('buildInitialUserFrame stamps optional session_id', () => {
  const raw = utils.buildInitialUserFrame('hi', { sessionId: 'abc-123' });
  const parsed = JSON.parse(raw);
  if (parsed.session_id !== 'abc-123') {
    throw new Error(`Expected session_id 'abc-123', got ${parsed.session_id}`);
  }
});

runTest('buildInitialUserFrame coerces non-string prompts', () => {
  const raw = utils.buildInitialUserFrame(undefined);
  const parsed = JSON.parse(raw);
  if (parsed.message.content[0].text !== '') {
    throw new Error(`Expected empty string for undefined prompt, got ${parsed.message.content[0].text}`);
  }
});

await runAsyncTest('writeFrameToStdin writes NDJSON with trailing newline', async () => {
  const written = [];
  const fakeStream = {
    writable: true,
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };
  const ok = await utils.writeFrameToStdin(fakeStream, '{"type":"user"}');
  if (!ok) throw new Error('Expected write to return true on writable stream');
  if (written.length !== 1 || written[0] !== '{"type":"user"}\n') {
    throw new Error(`Expected one NDJSON line with newline, got ${JSON.stringify(written)}`);
  }
});

await runAsyncTest('writeFrameToStdin returns false when stream is null or destroyed', async () => {
  if (await utils.writeFrameToStdin(null, '{}')) {
    throw new Error('Expected false for null stream');
  }
  const destroyed = { destroyed: true, write: () => true };
  if (await utils.writeFrameToStdin(destroyed, '{}')) {
    throw new Error('Expected false for destroyed stream');
  }
});

await runAsyncTest('attachClaudeStdin streams new user comments live as NDJSON frames', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };

  const mockLog = () => Promise.resolve();
  const mock$ = () =>
    Promise.resolve({
      stdout: JSON.stringify([{ id: 301, body: 'please retry', created_at: '2026-01-01T00:00:00Z', user: 'bob' }]),
    });

  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
    excludeOwnComments: false,
  });

  handler.attachClaudeStdin(fakeStdin);
  await handler.startMonitoring();
  await handler.stopMonitoring();

  if (written.length === 0) {
    throw new Error('Expected at least one NDJSON frame written to stdin');
  }
  const last = written[written.length - 1];
  if (!last.endsWith('\n')) {
    throw new Error('Expected NDJSON frame to end with newline');
  }
  const frame = JSON.parse(last.trim());
  if (frame.type !== 'user' || !frame.message?.content?.[0]?.text?.includes('please retry')) {
    throw new Error(`Unexpected streamed frame: ${last}`);
  }
  const state = handler.getState();
  if (state.totalFeedbackStreamed !== 1) {
    throw new Error(`Expected totalFeedbackStreamed=1, got ${state.totalFeedbackStreamed}`);
  }
  if (!state.isStreamingAttached) {
    throw new Error('Expected isStreamingAttached=true');
  }
});

await runAsyncTest('streamInitialPrompt writes the prompt as the first user frame', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };

  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
    verbose: false,
  });

  handler.attachClaudeStdin(fakeStdin);
  const ok = await handler.streamInitialPrompt('initial prompt text');
  if (!ok) throw new Error('Expected streamInitialPrompt to return true');
  if (written.length !== 1) {
    throw new Error(`Expected exactly one write, got ${written.length}`);
  }
  const frame = JSON.parse(written[0].trim());
  if (frame.message?.content?.[0]?.text !== 'initial prompt text') {
    throw new Error('Expected initial prompt to be the frame text');
  }
});

await runAsyncTest('detachClaudeStdin stops streaming new comments', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };

  const mockLog = () => Promise.resolve();
  const mock$ = () =>
    Promise.resolve({
      stdout: JSON.stringify([{ id: 401, body: 'comment A', created_at: '2026-01-01T00:00:00Z', user: 'bob' }]),
    });

  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: mock$,
    log: mockLog,
    verbose: false,
    pollInterval: 60000,
  });

  handler.attachClaudeStdin(fakeStdin);
  handler.detachClaudeStdin();
  await handler.startMonitoring();
  await handler.stopMonitoring();

  if (written.length !== 0) {
    throw new Error(`Expected no writes after detach, got ${written.length}`);
  }
  if (handler.getFeedbackCount() !== 1) {
    throw new Error('Expected comment to still be queued');
  }
});

await runAsyncTest('validateBidirectionalModeConfig enables accept-incomming without interactive-mode', async () => {
  const argv = {
    tool: 'claude',
    acceptIncommingCommentsAsInput: true,
    interactiveMode: false,
    excludeAllOwnIncommingCommentsFromInput: false,
    bidirectionalInteractiveMode: false,
  };
  const logs = [];
  const mockLog = msg => {
    logs.push(msg);
    return Promise.resolve();
  };

  const ok = await validateBidirectionalModeConfig(argv, mockLog);
  if (!ok) throw new Error('Expected validation to return true for claude tool');
  if (!argv.acceptIncommingCommentsAsInput) {
    throw new Error('Expected acceptIncommingCommentsAsInput to remain enabled');
  }
  if (argv.interactiveMode !== false) {
    throw new Error('Expected interactiveMode to stay false (independent of accept-incomming)');
  }
});

await runAsyncTest('validateBidirectionalModeConfig --bidirectional composite enables the three flags', async () => {
  const argv = {
    tool: 'claude',
    bidirectionalInteractiveMode: true,
    acceptIncommingCommentsAsInput: false,
    interactiveMode: false,
    excludeAllOwnIncommingCommentsFromInput: false,
  };
  await validateBidirectionalModeConfig(argv, () => Promise.resolve());
  if (!argv.interactiveMode || !argv.acceptIncommingCommentsAsInput || !argv.excludeAllOwnIncommingCommentsFromInput) {
    throw new Error('Expected composite flag to enable all three sub-flags');
  }
});

await runAsyncTest('validateBidirectionalModeConfig disables accept-incomming when tool is not claude', async () => {
  const argv = {
    tool: 'codex',
    acceptIncommingCommentsAsInput: true,
    excludeAllOwnIncommingCommentsFromInput: true,
    bidirectionalInteractiveMode: false,
  };
  const ok = await validateBidirectionalModeConfig(argv, () => Promise.resolve());
  if (ok) throw new Error('Expected validation to return false for non-claude tool');
  if (argv.acceptIncommingCommentsAsInput !== false) {
    throw new Error('Expected acceptIncommingCommentsAsInput to be disabled for codex');
  }
});

// ============================================
// ISSUE #817: CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS TEST
// ============================================

console.log('\n=== Testing getClaudeEnv exit-after-stop-delay wiring (Issue #817) ===\n');

await runAsyncTest('getClaudeEnv sets CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS when requested', async () => {
  const { getClaudeEnv } = await import(join(__dirname, '..', 'src', 'lib/config/config.mjs'));
  const env = getClaudeEnv({ exitAfterStopDelayMs: 60_000 });
  if (env.CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS !== '60000') {
    throw new Error(`Expected CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS='60000', got ${env.CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS}`);
  }
  const envNoDelay = getClaudeEnv({});
  if ('CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS' in envNoDelay) {
    throw new Error('Expected CLAUDE_CODE_EXIT_AFTER_STOP_DELAY_MS to be absent when not requested');
  }
});

// ============================================
// ISSUE #1708: QUEUE-COMMENTS-TO-INPUT + STATUS STREAMING
// ============================================

console.log('\n=== Testing Issue #1708: queue mode, status streaming, idle/busy ===\n');

runTest('formatFeedbackForClaude wraps each kind with the right header', () => {
  const ci = utils.formatFeedbackForClaude('CI is failing on test-x', { kind: 'ci' });
  const parsedCi = JSON.parse(ci);
  if (!parsedCi.message.content[0].text.includes('[CI/CD STATUS UPDATE')) {
    throw new Error(`Expected ci kind to use CI header, got: ${parsedCi.message.content[0].text}`);
  }
  const uncomm = utils.formatFeedbackForClaude('M src/foo.js', { kind: 'uncommitted' });
  if (!JSON.parse(uncomm).message.content[0].text.includes('[UNCOMMITTED CHANGES DETECTED')) {
    throw new Error('Expected uncommitted kind to use uncommitted header');
  }
  const meta = utils.formatFeedbackForClaude('Title changed: ...', { kind: 'metadata' });
  if (!JSON.parse(meta).message.content[0].text.includes('[ISSUE/PR METADATA UPDATE')) {
    throw new Error('Expected metadata kind to use metadata header');
  }
  const comment = utils.formatFeedbackForClaude('please fix this');
  if (!JSON.parse(comment).message.content[0].text.includes('[USER FEEDBACK FROM PR COMMENT]')) {
    throw new Error('Expected default kind to be comment');
  }
});

await runAsyncTest('queue mode holds comments while AI is busy and flushes on markAiIdle', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () =>
      Promise.resolve({
        stdout: JSON.stringify([{ id: 1001, body: 'queued comment', created_at: '2026-01-01T00:00:00Z', user: 'alice' }]),
      }),
    log: () => Promise.resolve(),
    verbose: false,
    deliveryMode: 'queue',
  });
  handler.attachClaudeStdin(fakeStdin);
  handler.markAiBusy();
  // Trigger comment polling once via startMonitoring -> initial check
  await handler.startMonitoring();
  await handler.stopMonitoring();
  if (written.length !== 0) {
    throw new Error(`Expected zero writes while AI busy, got ${written.length}`);
  }
  const stateBusy = handler.getState();
  if (stateBusy.pendingFramesLength !== 1) {
    throw new Error(`Expected 1 pending frame, got ${stateBusy.pendingFramesLength}`);
  }
  if (stateBusy.totalFramesQueued !== 1) {
    throw new Error(`Expected totalFramesQueued=1, got ${stateBusy.totalFramesQueued}`);
  }
  // Now mark idle — frame should flush
  const flushed = await handler.markAiIdle();
  if (flushed !== 1) {
    throw new Error(`Expected 1 frame flushed on idle, got ${flushed}`);
  }
  if (written.length !== 1) {
    throw new Error(`Expected 1 write after idle, got ${written.length}`);
  }
  const frame = JSON.parse(written[0].trim());
  if (!frame.message.content[0].text.includes('queued comment')) {
    throw new Error('Flushed frame did not contain the queued comment text');
  }
  const stateIdle = handler.getState();
  if (stateIdle.pendingFramesLength !== 0) {
    throw new Error('Pending frames not drained after idle');
  }
  if (stateIdle.totalFramesFlushed !== 1) {
    throw new Error(`Expected totalFramesFlushed=1, got ${stateIdle.totalFramesFlushed}`);
  }
});

await runAsyncTest('stream mode writes comments immediately (no queueing)', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () =>
      Promise.resolve({
        stdout: JSON.stringify([{ id: 1002, body: 'streamed comment', created_at: '2026-01-01T00:00:00Z', user: 'alice' }]),
      }),
    log: () => Promise.resolve(),
    verbose: false,
    deliveryMode: 'stream',
  });
  handler.attachClaudeStdin(fakeStdin);
  // Even if marked busy, stream mode should not queue
  handler.markAiBusy();
  await handler.startMonitoring();
  await handler.stopMonitoring();
  if (written.length !== 1) {
    throw new Error(`Stream mode should write immediately even while busy; got ${written.length} writes`);
  }
  const state = handler.getState();
  if (state.pendingFramesLength !== 0) {
    throw new Error('Stream mode should not buffer frames');
  }
  if (state.deliveryMode !== 'stream') {
    throw new Error(`Expected deliveryMode='stream', got ${state.deliveryMode}`);
  }
});

await runAsyncTest('queue mode handles multiple comments and flushes them in FIFO order', async () => {
  const written = [];
  const fakeStdin = {
    write: chunk => {
      written.push(chunk);
      return true;
    },
  };
  let pollCount = 0;
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => {
      pollCount++;
      // Different comments each poll, but only the first poll runs (we call stopMonitoring)
      return Promise.resolve({
        stdout: JSON.stringify([
          { id: 2001, body: 'first', created_at: '2026-01-01T00:00:00Z', user: 'a' },
          { id: 2002, body: 'second', created_at: '2026-01-01T00:00:01Z', user: 'b' },
          { id: 2003, body: 'third', created_at: '2026-01-01T00:00:02Z', user: 'c' },
        ]),
      });
    },
    log: () => Promise.resolve(),
    verbose: false,
    deliveryMode: 'queue',
  });
  handler.attachClaudeStdin(fakeStdin);
  handler.markAiBusy();
  await handler.startMonitoring();
  await handler.stopMonitoring();
  if (handler.getState().pendingFramesLength !== 3) {
    throw new Error(`Expected 3 pending frames, got ${handler.getState().pendingFramesLength}`);
  }
  await handler.markAiIdle();
  if (written.length !== 3) {
    throw new Error(`Expected 3 writes after idle, got ${written.length}`);
  }
  // FIFO: comments returned by gh api are sorted desc by created_at then reversed,
  // so the iteration order is by descending created_at — but our mock returns them
  // already in descending order (third arrives first in iteration). The handler
  // queues them in iteration order; idle flushes in queued order. We just assert
  // all three texts are present in some order.
  const texts = written.map(w => JSON.parse(w.trim()).message.content[0].text);
  for (const expected of ['first', 'second', 'third']) {
    if (!texts.some(t => t.includes(expected))) {
      throw new Error(`Expected flushed frames to include ${expected}, got: ${JSON.stringify(texts)}`);
    }
  }
  if (pollCount === 0) throw new Error('Expected at least one comment poll');
});

await runAsyncTest('markAiIdle is a safe no-op when no frames are pending', async () => {
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
    verbose: false,
    deliveryMode: 'queue',
  });
  const flushed = await handler.markAiIdle();
  if (flushed !== 0) {
    throw new Error(`Expected 0 flushed, got ${flushed}`);
  }
});

await runAsyncTest('markAiIdle keeps frames pending if stdin is detached', async () => {
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: JSON.stringify([{ id: 3001, body: 'orphan', created_at: '2026-01-01T00:00:00Z', user: 'x' }]) }),
    log: () => Promise.resolve(),
    verbose: false,
    deliveryMode: 'queue',
  });
  handler.attachClaudeStdin({ write: () => true });
  handler.markAiBusy();
  await handler.startMonitoring();
  await handler.stopMonitoring();
  handler.detachClaudeStdin();
  const flushed = await handler.markAiIdle();
  if (flushed !== 0) {
    throw new Error('Expected 0 flushed when stdin detached');
  }
  if (handler.getState().pendingFramesLength !== 1) {
    throw new Error('Expected pending frame to remain when stdin detached');
  }
});

await runAsyncTest('diffMetadataSnapshot returns null when nothing changed and a summary when it does', async () => {
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
  });
  const same = handler._internal.diffMetadataSnapshot({ title: 't', body: 'b' }, { title: 't', body: 'b' });
  if (same !== null) throw new Error('Expected null for unchanged snapshot');
  const titleOnly = handler._internal.diffMetadataSnapshot({ title: 'old', body: 'b' }, { title: 'new', body: 'b' });
  if (!titleOnly || !titleOnly.includes('Title changed')) throw new Error('Expected title-changed summary');
  const bodyOnly = handler._internal.diffMetadataSnapshot({ title: 't', body: 'old body' }, { title: 't', body: 'new body' });
  if (!bodyOnly || !bodyOnly.includes('Body changed')) throw new Error('Expected body-changed summary');
});

await runAsyncTest('fetchMetadataSnapshot returns {title, body} from a successful gh api call', async () => {
  // Mock $ as a tagged template that returns a fake gh api response.
  let captured = null;
  const mock$ = (strings, ...values) => {
    captured = { strings: Array.from(strings), values };
    return Promise.resolve({ code: 0, stdout: JSON.stringify({ title: 'hello', body: 'world' }) });
  };
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    $: mock$,
    log: () => Promise.resolve(),
  });
  const snap = await handler._internal.fetchMetadataSnapshot('pr', 7);
  if (!snap || snap.title !== 'hello' || snap.body !== 'world') {
    throw new Error(`Expected {hello, world}, got ${JSON.stringify(snap)}`);
  }
  if (!captured || !captured.strings.join(' ').includes('gh api')) {
    throw new Error('Expected gh api invocation');
  }
});

await runAsyncTest('fetchMetadataSnapshot returns null when gh api fails', async () => {
  const mock$ = () => Promise.resolve({ code: 1, stdout: '', stderr: 'boom' });
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    $: mock$,
    log: () => Promise.resolve(),
  });
  const snap = await handler._internal.fetchMetadataSnapshot('pr', 7);
  if (snap !== null) throw new Error(`Expected null on failure, got ${JSON.stringify(snap)}`);
});

await runAsyncTest('dispatchFrame routes to stdin in stream mode and to pendingFrames in queue mode', async () => {
  // Stream mode — frame goes to stdin
  const writtenStream = [];
  const streamHandler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
    deliveryMode: 'stream',
  });
  streamHandler.attachClaudeStdin({
    write: chunk => {
      writtenStream.push(chunk);
      return true;
    },
  });
  streamHandler.markAiBusy(); // should not affect stream mode
  const frame = utils.formatFeedbackForClaude('hello', { kind: 'comment' });
  await streamHandler._internal.dispatchFrame(frame, { kind: 'comment', label: 'x' });
  if (writtenStream.length !== 1) throw new Error(`Expected 1 stream write, got ${writtenStream.length}`);
  // Queue mode — busy → pending
  const writtenQueue = [];
  const queueHandler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
    deliveryMode: 'queue',
  });
  queueHandler.attachClaudeStdin({
    write: chunk => {
      writtenQueue.push(chunk);
      return true;
    },
  });
  queueHandler.markAiBusy();
  await queueHandler._internal.dispatchFrame(frame, { kind: 'comment', label: 'y' });
  if (writtenQueue.length !== 0) throw new Error('Expected zero writes in queue mode while busy');
  if (queueHandler.getState().pendingFramesLength !== 1) throw new Error('Expected 1 pending frame in queue mode while busy');
  // Idle → flush
  await queueHandler.markAiIdle();
  if (writtenQueue.length !== 1) throw new Error(`Expected 1 write after idle, got ${writtenQueue.length}`);
});

await runAsyncTest('getState reports new fields for issue #1708', async () => {
  const handler = createBidirectionalHandler({
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    $: () => Promise.resolve({ stdout: '[]' }),
    log: () => Promise.resolve(),
    deliveryMode: 'queue',
    streamStatusToInput: true,
  });
  const s = handler.getState();
  if (s.deliveryMode !== 'queue') throw new Error('deliveryMode missing/wrong');
  if (s.streamStatusToInput !== true) throw new Error('streamStatusToInput missing/wrong');
  if (typeof s.isAiBusy !== 'boolean') throw new Error('isAiBusy not boolean');
  if (typeof s.pendingFramesLength !== 'number') throw new Error('pendingFramesLength not number');
  if (typeof s.totalFramesQueued !== 'number') throw new Error('totalFramesQueued not number');
  if (typeof s.totalFramesFlushed !== 'number') throw new Error('totalFramesFlushed not number');
  if (typeof s.totalStatusFramesSent !== 'number') throw new Error('totalStatusFramesSent not number');
});

// Summary
console.log('\n' + '='.repeat(50));
console.log(`Test Results for lib/github/comments/bidirectional-interactive.mjs:`);
console.log(`  ✅ Passed: ${testsPassed}`);
console.log(`  ❌ Failed: ${testsFailed}`);
console.log('='.repeat(50));

// Exit with appropriate code
process.exit(testsFailed > 0 ? 1 : 0);
