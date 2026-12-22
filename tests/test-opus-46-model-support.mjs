#!/usr/bin/env node
// Test file for issue #1221: Claude Opus 4.6 model support
// Tests model aliases, [1m] suffix support, and backward compatibility
// Updated for Issue #1329: Sonnet 4.6 support (sonnet alias now maps to Sonnet 4.6)
// Updated for Issue #1620: Opus 4.7 support (opus alias now maps to Opus 4.7)

import assert from 'assert';

// Import the model validation module
const { CLAUDE_MODELS, validateModelName, parseModelWith1mSuffix, supports1mContext, getAvailableModelNames, claudeModels } = await import('../src/models/index.mjs');
const { mapModelToId, availableModels } = await import('../src/lib/agents/tools/claude.mjs');
const { isOpus46OrLater, getMaxOutputTokensForModel, getDefaultMaxThinkingBudgetForModel, claudeCode, DEFAULT_MAX_THINKING_BUDGET_OPUS_46 } = await import('../src/lib/config/config.mjs');

console.log('Testing Claude Opus 4.5/4.6 Model Support (Issue #1221, Issue #1238)\n');

let passed = 0;
let failed = 0;

const test = (name, fn) => {
  try {
    fn();
    console.log(`  ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ${name}`);
    console.log(`   Error: ${error.message}`);
    failed++;
  }
};

// ============================================================
// Section 1: Opus 4.6 Backward-Compat Tests (Issue #1433)
// Note: As of Issue #1832, the bare `opus` alias maps to Opus 4.8.
// Opus 4.6 must remain reachable via the explicit `opus-4-6` / `claude-opus-4-6` aliases.
// ============================================================
console.log('\n=== 1. Opus 4.6 Backward-Compat Tests (Issue #1433) ===');

test('opus-4-6 alias maps to claude-opus-4-6 in CLAUDE_MODELS', () => {
  assert.strictEqual(CLAUDE_MODELS['opus-4-6'], 'claude-opus-4-6', 'opus-4-6 should map to claude-opus-4-6');
});

test('opus-4-6 alias maps to claude-opus-4-6 in availableModels (lib/agents/tools/claude.mjs)', () => {
  assert.strictEqual(availableModels['opus-4-6'], 'claude-opus-4-6', 'opus-4-6 should map to claude-opus-4-6');
});

test('opus-4-6 alias maps to claude-opus-4-6 in claudeModels (models/index.mjs)', () => {
  assert.strictEqual(claudeModels['opus-4-6'], 'claude-opus-4-6', 'opus-4-6 should map to claude-opus-4-6');
});

test('validateModelName accepts opus-4-6 and maps to claude-opus-4-6', () => {
  const result = validateModelName('opus-4-6', 'claude');
  assert(result.valid, `opus-4-6 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-6', 'opus-4-6 should map to claude-opus-4-6');
});

test('mapModelToId maps opus-4-6 to claude-opus-4-6', () => {
  const result = mapModelToId('opus-4-6');
  assert.strictEqual(result, 'claude-opus-4-6', 'mapModelToId should map opus-4-6 to claude-opus-4-6');
});

// ============================================================
// Section 2: Direct Model ID Tests
// ============================================================
console.log('\n=== 2. Direct Model ID Tests ===');

test('validateModelName accepts claude-opus-4-6 directly', () => {
  const result = validateModelName('claude-opus-4-6', 'claude');
  assert(result.valid, `claude-opus-4-6 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-6', 'Should map to itself');
});

test('mapModelToId passes through claude-opus-4-6 unchanged', () => {
  const result = mapModelToId('claude-opus-4-6');
  assert.strictEqual(result, 'claude-opus-4-6', 'Full model ID should pass through unchanged');
});

// ============================================================
// Section 3: Backward Compatibility Tests
// ============================================================
console.log('\n=== 3. Backward Compatibility Tests ===');

test('claude-opus-4-5 alias maps to claude-opus-4-5-20251101', () => {
  const result = validateModelName('claude-opus-4-5', 'claude');
  assert(result.valid, `claude-opus-4-5 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-5-20251101', 'claude-opus-4-5 should map to claude-opus-4-5-20251101');
});

test('claude-opus-4-5-20251101 (full ID) still works', () => {
  const result = validateModelName('claude-opus-4-5-20251101', 'claude');
  assert(result.valid, `claude-opus-4-5-20251101 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-5-20251101', 'Should map to itself');
});

test('sonnet alias still works (now maps to Sonnet 5, Issue #2003)', () => {
  const result = validateModelName('sonnet', 'claude');
  assert(result.valid, `sonnet should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-sonnet-5-6', 'sonnet should map to claude-sonnet-5-6');
});

test('haiku alias still works (regression test)', () => {
  const result = validateModelName('haiku', 'claude');
  assert(result.valid, `haiku should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-haiku-5-5', 'haiku should map correctly (Haiku 5.5, Issue #2771)');
});

// ============================================================
// Section 4: [1m] Suffix Parsing Tests
// ============================================================
console.log('\n=== 4. [1m] Suffix Parsing Tests ===');

test('parseModelWith1mSuffix extracts base model and suffix for opus[1m]', () => {
  const result = parseModelWith1mSuffix('opus[1m]');
  assert.strictEqual(result.baseModel, 'opus', 'Base model should be opus');
  assert.strictEqual(result.has1mSuffix, true, 'Should have 1m suffix');
});

test('parseModelWith1mSuffix extracts base model and suffix for claude-opus-4-6[1m]', () => {
  const result = parseModelWith1mSuffix('claude-opus-4-6[1m]');
  assert.strictEqual(result.baseModel, 'claude-opus-4-6', 'Base model should be claude-opus-4-6');
  assert.strictEqual(result.has1mSuffix, true, 'Should have 1m suffix');
});

test('parseModelWith1mSuffix handles case-insensitive suffix [1M]', () => {
  const result = parseModelWith1mSuffix('opus[1M]');
  assert.strictEqual(result.baseModel, 'opus', 'Base model should be opus');
  assert.strictEqual(result.has1mSuffix, true, 'Should have 1m suffix');
});

test('parseModelWith1mSuffix returns no suffix for regular model', () => {
  const result = parseModelWith1mSuffix('opus');
  assert.strictEqual(result.baseModel, 'opus', 'Base model should be opus');
  assert.strictEqual(result.has1mSuffix, false, 'Should not have 1m suffix');
});

// ============================================================
// Section 5: [1m] Suffix Validation Tests
// ============================================================
console.log('\n=== 5. [1m] Suffix Validation Tests ===');

test('supports1mContext returns true for opus', () => {
  assert.strictEqual(supports1mContext('opus', 'claude'), true, 'opus should support 1M context');
});

test('supports1mContext returns true for claude-opus-4-6', () => {
  assert.strictEqual(supports1mContext('claude-opus-4-6', 'claude'), true, 'claude-opus-4-6 should support 1M context');
});

test('supports1mContext returns true for sonnet', () => {
  assert.strictEqual(supports1mContext('sonnet', 'claude'), true, 'sonnet should support 1M context');
});

test('supports1mContext returns false for haiku-4-5', () => {
  assert.strictEqual(supports1mContext('haiku-4-5', 'claude'), false, 'haiku-4-5 should not support 1M context');
});

test('supports1mContext returns true for haiku (Haiku 5.5 has a native 1M window, Issue #2771)', () => {
  assert.strictEqual(supports1mContext('haiku', 'claude'), true, 'haiku (Haiku 5.5) should support 1M context');
});

test('supports1mContext returns false for non-claude tools', () => {
  assert.strictEqual(supports1mContext('opus', 'opencode'), false, 'Non-claude tools should not support 1M context');
});

// ============================================================
// Section 6: [1m] Suffix with validateModelName Tests
// ============================================================
console.log('\n=== 6. [1m] Suffix with validateModelName Tests ===');

test('validateModelName accepts opus[1m] (now maps to Opus 5, Issue #2096)', () => {
  const result = validateModelName('opus[1m]', 'claude');
  assert(result.valid, `opus[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-5-6[1m]', 'Should map to claude-opus-5-6[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('validateModelName accepts claude-opus-4-6[1m]', () => {
  const result = validateModelName('claude-opus-4-6[1m]', 'claude');
  assert(result.valid, `claude-opus-4-6[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-6[1m]', 'Should map to claude-opus-4-6[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('validateModelName accepts sonnet[1m] (now maps to Sonnet 5, Issue #2003)', () => {
  const result = validateModelName('sonnet[1m]', 'claude');
  assert(result.valid, `sonnet[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-sonnet-5-6[1m]', 'Should map to claude-sonnet-5-6[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('validateModelName rejects haiku-4-5[1m] (unsupported)', () => {
  const result = validateModelName('haiku-4-5[1m]', 'claude');
  assert.strictEqual(result.valid, false, 'haiku-4-5[1m] should be invalid');
  assert(result.message.includes('does not support [1m]'), `Error should mention 1m not supported: ${result.message}`);
});

// ============================================================
// Section 7: mapModelToId with [1m] Suffix Tests
// ============================================================
console.log('\n=== 7. mapModelToId with [1m] Suffix Tests ===');

test('mapModelToId handles opus[1m] (now maps to Opus 5, Issue #2096)', () => {
  const result = mapModelToId('opus[1m]');
  assert.strictEqual(result, 'claude-opus-5-6[1m]', 'mapModelToId should handle opus[1m]');
});

test('mapModelToId handles claude-opus-4-6[1m]', () => {
  const result = mapModelToId('claude-opus-4-6[1m]');
  assert.strictEqual(result, 'claude-opus-4-6[1m]', 'mapModelToId should handle claude-opus-4-6[1m]');
});

test('mapModelToId handles sonnet[1m] (now maps to Sonnet 5, Issue #2003)', () => {
  const result = mapModelToId('sonnet[1m]');
  assert.strictEqual(result, 'claude-sonnet-5-6[1m]', 'mapModelToId should handle sonnet[1m]');
});

// ============================================================
// Section 8: Opus 4.5/4.6 Max Output Tokens Tests (Issue #1238)
// ============================================================
console.log('\n=== 8. Opus 4.5/4.6 Max Output Tokens Tests (Issue #1238) ===');

test('isOpus46OrLater returns true for opus (now maps to Opus 4.8, Issue #1832)', () => {
  assert.strictEqual(isOpus46OrLater('opus'), true, 'opus should be identified as Opus 4.6+ (now Opus 4.8)');
});

test('isOpus46OrLater returns true for claude-opus-4-6', () => {
  assert.strictEqual(isOpus46OrLater('claude-opus-4-6'), true, 'claude-opus-4-6 should be identified as Opus 4.6+');
});

test('isOpus46OrLater returns false for claude-opus-4-5-20251101', () => {
  assert.strictEqual(isOpus46OrLater('claude-opus-4-5-20251101'), false, 'claude-opus-4-5-20251101 should not be Opus 4.6+');
});

test('isOpus46OrLater returns false for sonnet', () => {
  assert.strictEqual(isOpus46OrLater('sonnet'), false, 'sonnet should not be Opus 4.6+');
});

test('getMaxOutputTokensForModel returns 128000 for opus (now Opus 4.8, Issue #1832)', () => {
  assert.strictEqual(getMaxOutputTokensForModel('opus'), claudeCode.maxOutputTokensOpus46, 'Opus 4.8 should have Opus 4.6+ max output tokens');
});

test('getMaxOutputTokensForModel returns opus46 max for opus-4-6', () => {
  assert.strictEqual(getMaxOutputTokensForModel('opus-4-6'), claudeCode.maxOutputTokensOpus46, 'opus-4-6 should have Opus 4.6 max output tokens');
});

test('getMaxOutputTokensForModel returns opus46 max for claude-opus-4-6', () => {
  assert.strictEqual(getMaxOutputTokensForModel('claude-opus-4-6'), claudeCode.maxOutputTokensOpus46, 'claude-opus-4-6 should have Opus 4.6 max output tokens');
});

test('getMaxOutputTokensForModel returns 128K for sonnet (now Sonnet 5, Issue #2003)', () => {
  assert.strictEqual(getMaxOutputTokensForModel('sonnet'), claudeCode.maxOutputTokensOpus46, 'Sonnet 5 should have 128K max output tokens');
});

// ============================================================
// Section 9: Opus 4.5/4.6 Thinking Budget Tests (Issue #1238)
// ============================================================
console.log('\n=== 9. Opus 4.5/4.6 Thinking Budget Tests (Issue #1238) ===');

test('DEFAULT_MAX_THINKING_BUDGET_OPUS_46 is 31999 (aligned with standard models, Issue #1238)', () => {
  assert.strictEqual(DEFAULT_MAX_THINKING_BUDGET_OPUS_46, 31999, 'Opus 4.6 default thinking budget should be 31999');
});

test('getDefaultMaxThinkingBudgetForModel returns 31999 for opus (now Opus 4.8, Issue #1832)', () => {
  assert.strictEqual(getDefaultMaxThinkingBudgetForModel('opus'), 31999, 'Opus 4.8 should have 31999 thinking budget');
});

test('getDefaultMaxThinkingBudgetForModel returns 31999 for opus-4-6 (aligned with standard, Issue #1238)', () => {
  assert.strictEqual(getDefaultMaxThinkingBudgetForModel('opus-4-6'), 31999, 'Opus 4.6 should have 31999 thinking budget');
});

test('getDefaultMaxThinkingBudgetForModel returns 31999 for sonnet', () => {
  assert.strictEqual(getDefaultMaxThinkingBudgetForModel('sonnet'), 31999, 'Sonnet should have 31999 thinking budget');
});

// ============================================================
// Section 10: Available Model Names Tests
// ============================================================
console.log('\n=== 10. Available Model Names Tests ===');

test('getAvailableModelNames includes opus for claude tool', () => {
  const names = getAvailableModelNames('claude');
  assert(names.includes('opus'), `opus should be in available model names: ${names.join(', ')}`);
});

test('getAvailableModelNames includes sonnet for claude tool', () => {
  const names = getAvailableModelNames('claude');
  assert(names.includes('sonnet'), `sonnet should be in available model names: ${names.join(', ')}`);
});

test('getAvailableModelNames lists opus-4-5 and still accepts claude-opus-4-5', () => {
  // Issue #2591: the listing shows short aliases only; full IDs stay valid.
  const names = getAvailableModelNames('claude');
  assert(names.includes('opus-4-5'), `opus-4-5 should be in available model names: ${names.join(', ')}`);
  assert(validateModelName('claude-opus-4-5', 'claude').valid, 'claude-opus-4-5 should still validate');
});

// ============================================================
// Section 10b: Shorter Alias Tests (Issue #1221 - PR comment feedback)
// ============================================================
console.log('\n=== 10b. Shorter Alias Tests ===');

test('opus-4-6 alias maps to claude-opus-4-6', () => {
  const result = validateModelName('opus-4-6', 'claude');
  assert(result.valid, `opus-4-6 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-6', 'opus-4-6 should map to claude-opus-4-6');
});

test('opus-4-5 alias maps to claude-opus-4-5-20251101', () => {
  const result = validateModelName('opus-4-5', 'claude');
  assert(result.valid, `opus-4-5 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-5-20251101', 'opus-4-5 should map to claude-opus-4-5-20251101');
});

test('sonnet-4-5 alias maps to claude-sonnet-4-5-20250929', () => {
  const result = validateModelName('sonnet-4-5', 'claude');
  assert(result.valid, `sonnet-4-5 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-sonnet-4-5-20250929', 'sonnet-4-5 should map to claude-sonnet-4-5-20250929');
});

test('haiku-4-5 alias maps to claude-haiku-4-5-20251001', () => {
  const result = validateModelName('haiku-4-5', 'claude');
  assert(result.valid, `haiku-4-5 should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-haiku-4-5-20251001', 'haiku-4-5 should map to claude-haiku-4-5-20251001');
});

test('opus-4-6[1m] supports 1M context', () => {
  const result = validateModelName('opus-4-6[1m]', 'claude');
  assert(result.valid, `opus-4-6[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-6[1m]', 'opus-4-6[1m] should map to claude-opus-4-6[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('sonnet-4-5[1m] supports 1M context', () => {
  const result = validateModelName('sonnet-4-5[1m]', 'claude');
  assert(result.valid, `sonnet-4-5[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-sonnet-4-5-20250929[1m]', 'sonnet-4-5[1m] should map to claude-sonnet-4-5-20250929[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('opus-4-5[1m] supports 1M context (Issue #1238)', () => {
  const result = validateModelName('opus-4-5[1m]', 'claude');
  assert(result.valid, `opus-4-5[1m] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-4-5-20251101[1m]', 'opus-4-5[1m] should map to claude-opus-4-5-20251101[1m]');
  assert.strictEqual(result.has1mSuffix, true, 'Should indicate 1m suffix');
});

test('mapModelToId handles opus-4-6', () => {
  const result = mapModelToId('opus-4-6');
  assert.strictEqual(result, 'claude-opus-4-6', 'mapModelToId should map opus-4-6 to claude-opus-4-6');
});

test('isOpus46OrLater returns true for opus-4-6', () => {
  assert.strictEqual(isOpus46OrLater('opus-4-6'), true, 'opus-4-6 should be identified as Opus 4.6+');
});

test('getMaxOutputTokensForModel returns opus46 max for opus-4-6', () => {
  assert.strictEqual(getMaxOutputTokensForModel('opus-4-6'), claudeCode.maxOutputTokensOpus46, 'opus-4-6 should have Opus 4.6 max output tokens');
});

// ============================================================
// Section 11: Case Insensitivity Tests (Issue #1238)
// ============================================================
console.log('\n=== 11. Case Insensitivity Tests (Issue #1238) ===');

test('validateModelName handles OPUS (uppercase, now maps to Opus 5.5, Issue #2096, #2771)', () => {
  const result = validateModelName('OPUS', 'claude');
  assert(result.valid, `OPUS should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-5-6', 'OPUS should map to claude-opus-5-6');
});

test('validateModelName handles OPUS[1M] (uppercase, now maps to Opus 5.5, Issue #2096, #2771)', () => {
  const result = validateModelName('OPUS[1M]', 'claude');
  assert(result.valid, `OPUS[1M] should be valid, got: ${result.message}`);
  assert.strictEqual(result.mappedModel, 'claude-opus-5-6[1m]', 'OPUS[1M] should map to claude-opus-5-6[1m]');
});

// ============================================================
// Summary
// ============================================================
console.log('\n' + '='.repeat(50));
console.log(`Test Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));

if (failed > 0) {
  console.log('\nSome tests failed!');
  process.exit(1);
} else {
  console.log('\nAll tests passed!');
  process.exit(0);
}
