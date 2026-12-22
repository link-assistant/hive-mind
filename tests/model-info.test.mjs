#!/usr/bin/env node
/**
 * @hive-mind-test-suite default
 * Model Information Library Unit Tests
 *
 * Tests for the models/index.mjs module (model info functions), including:
 * - getToolDisplayName() mapping
 * - buildModelInfoString() output formatting
 * - resolveModelId() alias resolution
 * - modelsUsed actual-vs-requested display
 *
 * Run with: node tests/model-info.test.mjs
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1225
 */

import assert from 'node:assert/strict';
import { getToolDisplayName, buildModelInfoString, resolveModelId } from '../src/models/index.mjs';

// Test utilities
let testsPassed = 0;
let testsFailed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

// ============================================================================
// getToolDisplayName Tests
// ============================================================================

console.log('\n📋 getToolDisplayName Tests\n');

test('getToolDisplayName returns "Anthropic Claude Code" for claude', () => {
  assert.equal(getToolDisplayName('claude'), 'Anthropic Claude Code');
});

test('getToolDisplayName returns "OpenAI Codex" for codex', () => {
  assert.equal(getToolDisplayName('codex'), 'OpenAI Codex');
});

test('getToolDisplayName returns "OpenCode" for opencode', () => {
  assert.equal(getToolDisplayName('opencode'), 'OpenCode');
});

test('getToolDisplayName returns "Agent CLI" for agent', () => {
  assert.equal(getToolDisplayName('agent'), 'Agent CLI');
});

test('getToolDisplayName returns "Google Gemini CLI" for gemini', () => {
  assert.equal(getToolDisplayName('gemini'), 'Google Gemini CLI');
});

test('getToolDisplayName returns "Qwen Code" for qwen', () => {
  assert.equal(getToolDisplayName('qwen'), 'Qwen Code');
});

test('getToolDisplayName returns "Google Gemini CLI" for gemini (alt invocation)', () => {
  assert.equal(getToolDisplayName('gemini'), 'Google Gemini CLI');
});

test('getToolDisplayName returns "AI tool" for unknown', () => {
  assert.equal(getToolDisplayName('unknown'), 'AI tool');
});

test('getToolDisplayName returns "AI tool" for null', () => {
  assert.equal(getToolDisplayName(null), 'AI tool');
});

test('getToolDisplayName returns "AI tool" for undefined', () => {
  assert.equal(getToolDisplayName(undefined), 'AI tool');
});

test('getToolDisplayName is case-insensitive', () => {
  assert.equal(getToolDisplayName('Claude'), 'Anthropic Claude Code');
  assert.equal(getToolDisplayName('CLAUDE'), 'Anthropic Claude Code');
  assert.equal(getToolDisplayName('CODEX'), 'OpenAI Codex');
});

// ============================================================================
// resolveModelId Tests
// ============================================================================

console.log('\n📋 resolveModelId Tests\n');

test('resolveModelId resolves "opus" for claude tool', () => {
  // opus maps to claude-opus-4-5 in current mapping
  const result = resolveModelId('opus', 'claude');
  assert.ok(result.startsWith('claude-opus'), `Expected claude-opus prefix but got: ${result}`);
});

test('resolveModelId resolves "sonnet" for claude tool', () => {
  const result = resolveModelId('sonnet', 'claude');
  assert.ok(result.startsWith('claude-sonnet'), `Expected claude-sonnet prefix but got: ${result}`);
});

test('resolveModelId resolves "haiku" for claude tool', () => {
  const result = resolveModelId('haiku', 'claude');
  assert.ok(result.startsWith('claude-haiku'), `Expected claude-haiku prefix but got: ${result}`);
});

test('resolveModelId resolves "grok" for agent tool', () => {
  assert.equal(resolveModelId('grok', 'agent'), 'opencode/grok-code');
});

test('resolveModelId resolves "sonnet" for agent tool', () => {
  assert.equal(resolveModelId('sonnet', 'agent'), 'anthropic/claude-sonnet-5-6'); // newest Sonnet (issue #2591)
});

test('resolveModelId resolves "gpt5" for codex tool', () => {
  assert.equal(resolveModelId('gpt5', 'codex'), 'gpt-5');
});

test('resolveModelId resolves "gpt-5.5" for codex tool', () => {
  assert.equal(resolveModelId('gpt-5.5', 'codex'), 'gpt-5.5');
});

test('resolveModelId resolves "flash" for gemini tool', () => {
  assert.equal(resolveModelId('flash', 'gemini'), 'flash'); // Gemini CLI rolling alias (issue #2591)
});

test('resolveModelId strips [1m] suffix', () => {
  const result = resolveModelId('opus[1m]', 'claude');
  assert.ok(result.startsWith('claude-opus'), `Expected claude-opus prefix but got: ${result}`);
  const result2 = resolveModelId('sonnet[1M]', 'claude');
  assert.ok(result2.startsWith('claude-sonnet'), `Expected claude-sonnet prefix but got: ${result2}`);
});

test('resolveModelId returns null for null input', () => {
  assert.equal(resolveModelId(null, 'claude'), null);
});

test('resolveModelId returns model as-is for unknown alias', () => {
  assert.equal(resolveModelId('custom-model', 'claude'), 'custom-model');
});

test('resolveModelId defaults to claude tool when tool is null', () => {
  const result = resolveModelId('opus', null);
  assert.ok(result.startsWith('claude-opus'), `Expected claude-opus prefix but got: ${result}`);
});

// ============================================================================
// buildModelInfoString Tests - New format with modelsUsed
// ============================================================================

console.log('\n📋 buildModelInfoString Tests\n');

test('buildModelInfoString returns empty string when no data', () => {
  assert.equal(buildModelInfoString({}), '');
  assert.equal(buildModelInfoString(), '');
});

test('matched IDs and aliases show one model followed by thinking effort', () => {
  for (const requestedModel of ['sol', 'gpt-6.2-sol', 'openai/gpt-6.2-sol']) {
    const result = buildModelInfoString({ tool: 'codex', requestedModel, modelsUsed: [{ modelId: 'gpt-6.2-sol', modelInfo: { name: 'GPT-6.2 Sol' } }], thinkingInfo: 'high (~23999 tokens)' });
    assert.equal(result, '\n\n### 🤖 **Models used:**\n- Tool: OpenAI Codex\n- **Model: GPT-6.2 Sol** (`gpt-6.2-sol`)\n- Thinking level: high (~23999 tokens)');
  }
});

test('missing metadata never doubles an ID and a shared prefix does not hide a fallback', () => {
  const result = buildModelInfoString({ tool: 'claude', requestedModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-5', modelsUsed: [{ modelId: 'claude-opus-5' }] });
  assert.match(result, /⚠️.*at capacity/);
  assert.equal(result.match(/`claude-opus-5`/g).length, 1);
  assert.equal(result.match(/`claude-opus-5-5`/g).length, 1);
});

test('buildModelInfoString includes tool name', () => {
  const result = buildModelInfoString({
    tool: 'claude',
    requestedModel: 'opus',
    modelsUsed: [{ modelId: 'claude-opus-4-5-20251101', modelInfo: null }],
  });
  assert.ok(result.includes('Tool: Anthropic Claude Code'), `Expected "Tool: Anthropic Claude Code" but got: ${result}`);
});

test('buildModelInfoString includes requested model', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    modelsUsed: [{ modelId: 'claude-opus-4-5-20251101', modelInfo: null }],
  });
  assert.ok(result.includes('Requested: `opus`'), `Expected "Requested: \`opus\`" but got: ${result}`);
});

test('buildModelInfoString shows header emoji', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    modelsUsed: [{ modelId: 'claude-opus-4-5-20251101', modelInfo: null }],
  });
  assert.ok(result.includes('### 🤖 **Models used:**'), `Expected header but got: ${result}`);
});

test('buildModelInfoString shows model in bold when matches requested (single model)', () => {
  // Match the current bundled alias.
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      {
        modelId: 'claude-opus-5-6',
        modelInfo: { name: 'Claude Opus 5.6', provider: 'Anthropic', knowledge: '2026-05' },
      },
    ],
  });
  assert.ok(result.includes('**Model: Claude Opus 5.6**'), `Expected bold model but got: ${result}`);
  assert.ok(!result.includes('⚠️'), `Should not have warning when model matches but got: ${result}`);
});

test('buildModelInfoString shows warning when model does not match the requested', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      {
        modelId: 'claude-sonnet-4-6',
        modelInfo: { name: 'Claude Sonnet 4.6', provider: 'Anthropic' },
      },
    ],
  });
  assert.ok(result.includes('**Model: Claude Sonnet 4.6**'), `Expected bold model but got: ${result}`);
  assert.ok(result.includes('⚠️'), `Expected warning when model doesn't match but got: ${result}`);
  assert.ok(result.includes('does not match the requested'), `Expected mismatch message but got: ${result}`);
});

// Issue #2037 (review): an expected fallback (actual model == configured fallback)
// should still be surfaced as a ⚠️ warning — the user did not get the model they
// requested in full detail — but with a clear "automatically fell back" explanation.
test('buildModelInfoString warns and explains the automatic capacity fallback when actual model matches the configured fallback', () => {
  const result = buildModelInfoString({
    requestedModel: 'gpt-5.6-sol',
    tool: 'codex',
    fallbackModel: 'gpt-5.6-terra',
    modelsUsed: [
      {
        modelId: 'gpt-5.6-terra',
        modelInfo: { name: 'GPT-5.6 Terra', provider: 'OpenAI' },
      },
    ],
  });
  assert.ok(result.includes('**Model: GPT-5.6 Terra**'), `Expected bold model but got: ${result}`);
  assert.ok(result.includes('⚠️'), `Expected a warning for the fallback but got: ${result}`);
  assert.ok(result.includes('was unavailable (at capacity)'), `Expected capacity explanation but got: ${result}`);
  assert.ok(result.includes('automatically fell back'), `Expected fallback note but got: ${result}`);
  assert.ok(!result.includes('does not match the requested'), `Did not expect the generic mismatch phrasing but got: ${result}`);
});

// Issue #2037 (review): when per-model output-token usage is available, the warning
// reports the share of output tokens the fallback model produced.
test('buildModelInfoString reports fallback output-token share when modelUsage is provided', () => {
  const result = buildModelInfoString({
    requestedModel: 'gpt-5.6-sol',
    tool: 'codex',
    fallbackModel: 'gpt-5.6-terra',
    modelsUsed: [{ modelId: 'gpt-5.6-terra', modelInfo: { name: 'GPT-5.6 Terra', provider: 'OpenAI' } }],
    modelUsage: {
      'gpt-5.6-terra': { outputTokens: 750 },
      'gpt-5.6-sol': { outputTokens: 250 },
    },
  });
  assert.ok(result.includes('75% of output tokens'), `Expected output-token share but got: ${result}`);
});

// Issue #2037: when the actual model matches neither the requested model nor the
// configured fallback, the ⚠️ warning must still appear.
test('buildModelInfoString still warns when actual model matches neither requested nor fallback', () => {
  const result = buildModelInfoString({
    requestedModel: 'gpt-5.6-sol',
    tool: 'codex',
    fallbackModel: 'gpt-5.4',
    modelsUsed: [
      {
        modelId: 'gpt-5.5',
        modelInfo: { name: 'GPT-5.5', provider: 'OpenAI' },
      },
    ],
  });
  assert.ok(result.includes('⚠️'), `Expected warning but got: ${result}`);
  assert.ok(result.includes('does not match the requested'), `Expected mismatch message but got: ${result}`);
});

test('buildModelInfoString shows additional models', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      { modelId: 'claude-opus-4-5-20251101', modelInfo: { name: 'Claude Opus 4.5', provider: 'Anthropic' } },
      { modelId: 'claude-haiku-4-5-20251001', modelInfo: { name: 'Claude Haiku 4.5', provider: 'Anthropic' } },
    ],
  });
  assert.ok(result.includes('**Main model: Claude Opus 4.5**'), `Expected "Main model" label for multi-model but got: ${result}`);
  assert.ok(result.includes('**Additional models:**'), `Expected "Additional models:" but got: ${result}`);
  assert.ok(result.includes('**Claude Haiku 4.5**'), `Expected haiku model in additional but got: ${result}`);
});

test('buildModelInfoString with model metadata shows ID in compact format', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      {
        modelId: 'claude-opus-4-5-20251101',
        modelInfo: { name: 'Claude Opus 4.5', provider: 'Anthropic', knowledge: '2025-09' },
      },
    ],
  });
  assert.ok(result.includes('(`claude-opus-4-5-20251101`)'), `Expected model ID in compact format but got: ${result}`);
});

test('buildModelInfoString falls back to modelInfo when no modelsUsed', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    modelInfo: { name: 'Claude Opus 4.6', id: 'claude-opus-4-6', provider: 'Anthropic', knowledge: '2025-05' },
  });
  assert.ok(result.includes('Model: Claude Opus 4.6'), `Expected model name but got: ${result}`);
  assert.ok(result.includes('Anthropic'), `Expected provider but got: ${result}`);
  assert.ok(result.includes('2025-05'), `Expected knowledge cutoff but got: ${result}`);
});

test('buildModelInfoString falls back to pricingInfo when no modelsUsed or modelInfo', () => {
  const result = buildModelInfoString({
    pricingInfo: { modelId: 'opencode/grok-code', modelName: 'grok-code', provider: 'OpenCode Zen' },
  });
  assert.ok(result.includes('grok-code'), `Expected model name from pricingInfo but got: ${result}`);
  assert.ok(result.includes('OpenCode Zen'), `Expected provider from pricingInfo but got: ${result}`);
});

test('buildModelInfoString with modelsUsed with no metadata shows model ID', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    modelsUsed: [{ modelId: 'claude-opus-4-5-20251101', modelInfo: null }],
  });
  assert.ok(result.includes('claude-opus-4-5-20251101'), `Expected model ID but got: ${result}`);
});

// ============================================================================
// resolveModelId - Per-tool coverage for all supported tools
// ============================================================================

console.log('\n📋 resolveModelId - All Tools Coverage\n');

test('resolveModelId resolves "opus" for opencode tool', () => {
  const result = resolveModelId('opus', 'opencode');
  assert.ok(result.includes('claude') || result.includes('opus'), `Expected opus-related ID but got: ${result}`);
});

test('resolveModelId resolves "gpt4" for opencode tool', () => {
  const result = resolveModelId('gpt4', 'opencode');
  assert.equal(result, 'openai/gpt-4');
});

test('resolveModelId resolves "gpt4o" for opencode tool', () => {
  const result = resolveModelId('gpt4o', 'opencode');
  assert.equal(result, 'openai/gpt-4o');
});

test('resolveModelId resolves "grok" for opencode tool', () => {
  const result = resolveModelId('grok', 'opencode');
  assert.equal(result, 'opencode/grok-code');
});

test('resolveModelId resolves "gpt-5.3-codex" for codex tool', () => {
  const result = resolveModelId('gpt-5.3-codex', 'codex');
  assert.equal(result, 'gpt-5.3-codex');
});

test('resolveModelId resolves "gpt4o" for codex tool', () => {
  const result = resolveModelId('gpt4o', 'codex');
  assert.equal(result, 'gpt-4o');
});

test('resolveModelId resolves "opus" for codex tool', () => {
  const result = resolveModelId('opus', 'codex');
  assert.ok(result.includes('claude') || result.includes('opus'), `Expected opus-related ID but got: ${result}`);
});

test('resolveModelId resolves "opus" for agent tool', () => {
  const result = resolveModelId('opus', 'agent');
  assert.ok(result.includes('claude') || result.includes('opus'), `Expected opus-related ID but got: ${result}`);
});

test('resolveModelId resolves "haiku" for agent tool', () => {
  const result = resolveModelId('haiku', 'agent');
  assert.ok(result.includes('haiku'), `Expected haiku ID but got: ${result}`);
});

test('resolveModelId returns model as-is when not in map for agent tool', () => {
  const result = resolveModelId('custom-model-123', 'agent');
  assert.equal(result, 'custom-model-123');
});

test('resolveModelId resolves "qwen" for qwen tool', () => {
  assert.equal(resolveModelId('qwen', 'qwen'), 'qwen3-coder-plus');
});

test('resolveModelId resolves "gemini" for gemini tool', () => {
  assert.equal(resolveModelId('gemini', 'gemini'), 'flash'); // Gemini CLI rolling alias (issue #2591)
});

// ============================================================================
// buildModelInfoString - Per-tool coverage for all supported tools
// ============================================================================

console.log('\n📋 buildModelInfoString - All Tools Coverage\n');

test('buildModelInfoString shows "Codex" tool name for codex', () => {
  const result = buildModelInfoString({
    tool: 'codex',
    requestedModel: 'gpt5',
    modelsUsed: [{ modelId: 'gpt-5', modelInfo: { name: 'GPT-5', provider: 'OpenAI' } }],
  });
  assert.ok(result.includes('Tool: OpenAI Codex'), `Expected "Tool: OpenAI Codex" but got: ${result}`);
  assert.ok(result.includes('**Model: GPT-5**'), `Expected bold model name but got: ${result}`);
  assert.ok(result.includes('(`gpt-5`)'), `Expected model ID in compact format but got: ${result}`);
});

test('buildModelInfoString shows "OpenCode" tool name for opencode', () => {
  const result = buildModelInfoString({
    tool: 'opencode',
    requestedModel: 'grok',
    modelsUsed: [{ modelId: 'opencode/grok-code', modelInfo: { name: 'Grok Code', provider: 'xAI' } }],
  });
  assert.ok(result.includes('Tool: OpenCode'), `Expected "Tool: OpenCode" but got: ${result}`);
  assert.ok(result.includes('Grok Code'), `Expected model name but got: ${result}`);
});

test('buildModelInfoString shows "Agent" tool name for agent', () => {
  const result = buildModelInfoString({
    tool: 'agent',
    requestedModel: 'grok',
    modelsUsed: [{ modelId: 'opencode/grok-code', modelInfo: { name: 'Grok Code', provider: 'OpenCode Zen' } }],
  });
  assert.ok(result.includes('Tool: Agent CLI'), `Expected "Tool: Agent CLI" but got: ${result}`);
});

test('buildModelInfoString shows "Gemini" tool name for gemini', () => {
  const result = buildModelInfoString({
    tool: 'gemini',
    requestedModel: 'flash',
    modelsUsed: [{ modelId: 'gemini-2.5-flash', modelInfo: { name: 'Gemini 2.5 Flash', provider: 'Google' } }],
  });
  assert.ok(result.includes('Tool: Google Gemini CLI'), `Expected "Tool: Google Gemini CLI" but got: ${result}`);
  assert.ok(result.includes('Gemini 2.5 Flash'), `Expected Gemini model name but got: ${result}`);
});

test('buildModelInfoString shows "Qwen Code" tool name for qwen', () => {
  const result = buildModelInfoString({
    tool: 'qwen',
    requestedModel: 'qwen3-coder-plus',
    modelsUsed: [{ modelId: 'qwen3-coder-plus', modelInfo: { name: 'Qwen3 Coder Plus', provider: 'Alibaba Cloud' } }],
  });
  assert.ok(result.includes('Tool: Qwen Code'), `Expected "Tool: Qwen Code" but got: ${result}`);
  assert.ok(result.includes('Qwen3 Coder Plus'), `Expected Qwen model name but got: ${result}`);
});

test('buildModelInfoString shows "Google Gemini CLI" tool name for gemini (alt invocation)', () => {
  const result = buildModelInfoString({
    tool: 'gemini',
    requestedModel: 'gemini',
    modelsUsed: [{ modelId: 'gemini-2.5-flash', modelInfo: { name: 'Gemini 2.5 Flash', provider: 'Google' } }],
  });
  assert.ok(result.includes('Tool: Google Gemini CLI'), `Expected "Tool: Google Gemini CLI" but got: ${result}`);
  assert.ok(result.includes('Gemini 2.5 Flash'), `Expected Gemini model name but got: ${result}`);
});

test('buildModelInfoString shows warning for codex when actual model does not match the requested', () => {
  const result = buildModelInfoString({
    tool: 'codex',
    requestedModel: 'gpt5',
    modelsUsed: [{ modelId: 'gpt-4o', modelInfo: { name: 'GPT-4o', provider: 'OpenAI' } }],
  });
  assert.ok(result.includes('⚠️'), `Expected warning when model doesn't match but got: ${result}`);
  assert.ok(result.includes('does not match the requested'), `Expected mismatch message but got: ${result}`);
});

test('buildModelInfoString shows warning for agent when actual model does not match the requested', () => {
  const result = buildModelInfoString({
    tool: 'agent',
    requestedModel: 'opus',
    modelsUsed: [{ modelId: 'opencode/grok-code', modelInfo: { name: 'Grok Code', provider: 'OpenCode Zen' } }],
  });
  assert.ok(result.includes('⚠️'), `Expected warning for agent mismatch but got: ${result}`);
});

test('buildModelInfoString no warning for agent when actual model matches requested', () => {
  const result = buildModelInfoString({
    tool: 'agent',
    requestedModel: 'grok',
    modelsUsed: [{ modelId: 'opencode/grok-code', modelInfo: { name: 'Grok Code', provider: 'OpenCode Zen' } }],
  });
  assert.ok(!result.includes('⚠️'), `Should not have warning when model matches but got: ${result}`);
});

test('buildModelInfoString uses pricingInfo for agent tool when no modelsUsed', () => {
  const result = buildModelInfoString({
    tool: 'agent',
    pricingInfo: { modelId: 'opencode/grok-code', modelName: 'grok-code', provider: 'OpenCode Zen' },
  });
  assert.ok(result.includes('grok-code'), `Expected grok-code from pricingInfo but got: ${result}`);
  assert.ok(result.includes('OpenCode Zen'), `Expected provider from pricingInfo but got: ${result}`);
});

test('buildModelInfoString uses pricingInfo for codex tool when no modelsUsed', () => {
  const result = buildModelInfoString({
    tool: 'codex',
    pricingInfo: { modelId: 'gpt-5', modelName: 'GPT-5', provider: 'OpenAI' },
  });
  assert.ok(result.includes('GPT-5'), `Expected GPT-5 from pricingInfo but got: ${result}`);
  assert.ok(result.includes('OpenAI'), `Expected OpenAI provider from pricingInfo but got: ${result}`);
});

// ============================================================================
// Issue #1454: Multi-model display regression tests
// ============================================================================

console.log('\n📋 Issue #1454: Multi-model display Tests\n');

test('buildModelInfoString shows "Main model" + "Additional models" for opus+haiku (Issue #1454)', () => {
  // This is the exact scenario from Issue #1454: Claude Code used both opus and haiku,
  // but only opus was displayed because session JSONL didn't contain haiku entries
  // Updated for Issue #1620: opus now maps to claude-opus-4-7
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      { modelId: 'claude-opus-4-7', modelInfo: { name: 'Claude Opus 4.7', provider: 'Anthropic' } },
      { modelId: 'claude-haiku-4-5-20251001', modelInfo: { name: 'Claude Haiku 4.5', provider: 'Anthropic' } },
    ],
  });
  assert.ok(result.includes('### 🤖 **Models used:**'), `Expected header but got: ${result}`);
  assert.ok(result.includes('Tool: Anthropic Claude Code'), `Expected tool name but got: ${result}`);
  assert.ok(result.includes('Requested: `opus`'), `Expected requested model but got: ${result}`);
  assert.ok(result.includes('**Main model: Claude Opus 4.7**'), `Expected "Main model" label but got: ${result}`);
  assert.ok(result.includes('(`claude-opus-4-7`)'), `Expected opus ID but got: ${result}`);
  assert.ok(result.includes('**Additional models:**'), `Expected "Additional models:" but got: ${result}`);
  assert.ok(result.includes('**Claude Haiku 4.5**'), `Expected haiku in additional models but got: ${result}`);
  assert.ok(result.includes('(`claude-haiku-4-5-20251001`)'), `Expected haiku ID but got: ${result}`);
});

test('buildModelInfoString shows "Model" (not "Main model") for single model (Issue #1454)', () => {
  // When only one model is used, the label should be "Model" not "Main model"
  // Match the current bundled alias.
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [{ modelId: 'claude-opus-5', modelInfo: { name: 'Claude Opus 5', provider: 'Anthropic' } }],
  });
  assert.ok(result.includes('**Model: Claude Opus 5**'), `Expected "Model" label but got: ${result}`);
  assert.ok(!result.includes('Main model'), `Should NOT have "Main model" for single model but got: ${result}`);
  assert.ok(!result.includes('Additional models'), `Should NOT have "Additional models" for single model but got: ${result}`);
});

test('buildModelInfoString handles three models correctly (Issue #1454)', () => {
  const result = buildModelInfoString({
    requestedModel: 'opus',
    tool: 'claude',
    modelsUsed: [
      { modelId: 'claude-opus-4-7', modelInfo: { name: 'Claude Opus 4.7', provider: 'Anthropic' } },
      { modelId: 'claude-haiku-4-5-20251001', modelInfo: { name: 'Claude Haiku 4.5', provider: 'Anthropic' } },
      { modelId: 'claude-sonnet-4-6', modelInfo: { name: 'Claude Sonnet 4.6', provider: 'Anthropic' } },
    ],
  });
  assert.ok(result.includes('**Main model: Claude Opus 4.7**'), `Expected main model but got: ${result}`);
  assert.ok(result.includes('**Additional models:**'), `Expected additional models section but got: ${result}`);
  assert.ok(result.includes('**Claude Haiku 4.5**'), `Expected haiku but got: ${result}`);
  assert.ok(result.includes('**Claude Sonnet 4.6**'), `Expected sonnet but got: ${result}`);
});

// ============================================================================
// getModelInfoForComment - Async tests with mocked metadata
// ============================================================================

console.log('\n📋 getModelInfoForComment - Async Tests\n');

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
    testsPassed++;
  } catch (error) {
    console.log(`❌ ${name}`);
    console.log(`   Error: ${error.message}`);
    testsFailed++;
  }
}

// Import getModelInfoForComment for async tests
const { getModelInfoForComment } = await import('../src/models/index.mjs');

await asyncTest('getModelInfoForComment returns string (no crash)', async () => {
  const result = await getModelInfoForComment({ requestedModel: 'sonnet', tool: 'claude' });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
});

await asyncTest('getModelInfoForComment with null inputs returns string', async () => {
  const result = await getModelInfoForComment({});
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.equal(result, '', 'Expected empty string for no inputs');
});

await asyncTest('getModelInfoForComment with agent tool and pricingInfo', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'grok',
    tool: 'agent',
    pricingInfo: { modelId: 'opencode/grok-code', modelName: 'grok-code' },
    actualModelIds: ['opencode/grok-code'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('grok-code') || result.includes('opencode/grok-code'), `Expected grok model in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment with codex tool and actual model IDs', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'gpt5',
    tool: 'codex',
    actualModelIds: ['gpt-5'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('gpt-5') || result.includes('Codex'), `Expected codex/gpt model in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment with opencode tool and actual model IDs', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'grok',
    tool: 'opencode',
    actualModelIds: ['opencode/grok-code'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('OpenCode') || result.includes('grok'), `Expected opencode/grok in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment with qwen tool and actual model IDs', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'qwen3-coder-plus',
    tool: 'qwen',
    actualModelIds: ['qwen3-coder-plus'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('Qwen Code') || result.includes('qwen3-coder-plus'), `Expected qwen model in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment with gemini tool and actual model IDs', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'gemini',
    tool: 'gemini',
    actualModelIds: ['gemini-2.5-flash'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('Gemini CLI') || result.includes('gemini-2.5-flash'), `Expected gemini model in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment with multiple actual models (main + supporting)', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'opus',
    tool: 'claude',
    actualModelIds: ['claude-opus-4-5-20251101', 'claude-haiku-4-5-20251001'],
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  assert.ok(result.includes('claude-opus'), `Expected opus model in output but got: ${result}`);
  assert.ok(result.includes('claude-haiku') || result.includes('Additional'), `Expected additional model in output but got: ${result}`);
});

await asyncTest('getModelInfoForComment pricingInfo model used when no actualModelIds', async () => {
  const result = await getModelInfoForComment({
    tool: 'agent',
    pricingInfo: { modelId: 'opencode/grok-code', modelName: 'grok-code', provider: 'OpenCode Zen' },
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  // pricingInfo.modelId should be used when no actualModelIds
  assert.ok(result.includes('grok'), `Expected grok model from pricingInfo but got: ${result}`);
});

await asyncTest('getModelInfoForComment falls back to resolved model when nothing else provided', async () => {
  const result = await getModelInfoForComment({
    requestedModel: 'sonnet',
    tool: 'claude',
  });
  assert.equal(typeof result, 'string', `Expected string but got: ${typeof result}`);
  // Should at minimum show the requested model
  assert.ok(result.includes('sonnet') || result.includes('claude-sonnet'), `Expected sonnet model in output but got: ${result}`);
});

// ============================================================================
// Summary
// ============================================================================

console.log('\n' + '='.repeat(60));
console.log(`\n📊 Results: ${testsPassed} passed, ${testsFailed} failed, ${testsPassed + testsFailed} total\n`);

if (testsFailed > 0) {
  process.exit(1);
}
