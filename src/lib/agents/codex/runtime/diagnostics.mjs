/**
 * Codex diagnostic-line parsing and sub-session reconstruction.
 *
 * Extracted from src/lib/agents/tools/codex.mjs (issue #2175) so that file stays under the
 * 1350-line early-warning threshold that protects concurrent merges (#1593).
 * Behaviour is unchanged.
 *
 * Codex emits its context window, auto-compact limit and successful
 * `/responses/compact` calls only as `codex_otel.log_only:` diagnostic lines on
 * stderr (with RUST_LOG=debug). They provide live evidence that a
 * compactification happened, which is what lets the token usage of a single
 * Codex run be split back into the sub-sessions the user actually experienced.
 */

import { findCodexThreadRollout } from '../sessions.mjs';
import { forEachLogLine } from '../../../logging/bounded-read.mjs';
import { getCumulativeContextInputTokens } from '../../../prompts/context-fill.mjs';

const CODEX_COMPACT_API_ENDPOINT = '/responses/compact';
const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const getCodexDiagnosticValue = (line, key) => {
  const match = line.match(new RegExp(`${escapeRegExp(key)}=(?:"([^"]*)"|([^\\s")]+))`));
  return match?.[1] ?? match?.[2] ?? null;
};
const getCodexDiagnosticInteger = (line, key) => {
  const value = getCodexDiagnosticValue(line, key);
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};
const getCodexDiagnosticTimestamp = line => {
  const eventTimestamp = getCodexDiagnosticValue(line, 'event.timestamp');
  if (eventTimestamp) return eventTimestamp;
  const logPrefixMatch = line.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+Z)\]/u);
  return logPrefixMatch?.[1] ?? null;
};
const isSuccessfulCodexCompactRequestLine = line => {
  if (!line.includes('codex_otel.log_only:')) return false;
  if (!line.includes('event.name="codex.api_request"')) return false;
  if (!line.includes(`endpoint="${CODEX_COMPACT_API_ENDPOINT}"`)) return false;
  const statusCode = getCodexDiagnosticInteger(line, 'http.response.status_code');
  return !line.includes('http.response.status_code=') || (statusCode >= 200 && statusCode < 300);
};

const splitTokenCountEvenly = (total, partCount) => {
  const safeTotal = Math.max(0, Math.round(total || 0));
  const safePartCount = Math.max(1, Math.round(partCount || 1));
  const base = Math.floor(safeTotal / safePartCount);
  let remainder = safeTotal % safePartCount;
  return Array.from({ length: safePartCount }, () => {
    const value = base + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    return value;
  });
};
const splitCodexSubSessionInputTokens = (total, partCount, autoCompactTokenLimit = null) => {
  const safeTotal = Math.max(0, Math.round(total || 0));
  const safePartCount = Math.max(1, Math.round(partCount || 1));
  const safeLimit = Number.isFinite(autoCompactTokenLimit) && autoCompactTokenLimit > 0 ? Math.round(autoCompactTokenLimit) : null;
  if (safePartCount <= 1) return [safeTotal];
  if (safeLimit && safeTotal > safeLimit * (safePartCount - 1)) {
    const chunks = [];
    let remaining = safeTotal;
    for (let i = 0; i < safePartCount - 1; i++) {
      const chunk = Math.min(safeLimit, remaining);
      chunks.push(chunk);
      remaining -= chunk;
    }
    chunks.push(Math.max(0, remaining));
    return chunks;
  }
  return splitTokenCountEvenly(safeTotal, safePartCount);
};
const splitTokenCountByWeights = (total, weights) => {
  const safeTotal = Math.max(0, Math.round(total || 0));
  const safeWeights = Array.isArray(weights) && weights.length > 0 ? weights.map(weight => Math.max(0, weight || 0)) : [1];
  const weightTotal = safeWeights.reduce((sum, weight) => sum + weight, 0);
  if (weightTotal <= 0) return splitTokenCountEvenly(safeTotal, safeWeights.length);
  let allocated = 0;
  return safeWeights.map((weight, index) => {
    if (index === safeWeights.length - 1) return Math.max(0, safeTotal - allocated);
    const value = Math.floor((safeTotal * weight) / weightTotal);
    allocated += value;
    return value;
  });
};
export const rebuildCodexSubSessionsFromCompactifications = tokenUsage => {
  const compactifications = Array.isArray(tokenUsage.compactifications) ? tokenUsage.compactifications : [];
  if (compactifications.length === 0 || (tokenUsage.stepCount || 0) === 0) {
    tokenUsage.subSessions = Array.isArray(tokenUsage.subSessions) ? tokenUsage.subSessions : [];
    return;
  }

  const subSessionCount = compactifications.length + 1;
  const inputChunks = splitCodexSubSessionInputTokens(tokenUsage.inputTokens || 0, subSessionCount, tokenUsage.autoCompactTokenLimit);
  const cacheWriteChunks = splitTokenCountByWeights(tokenUsage.cacheWriteTokens || 0, inputChunks);
  const cacheReadChunks = splitTokenCountByWeights(tokenUsage.cacheReadTokens || 0, inputChunks);
  const outputChunks = splitTokenCountByWeights(tokenUsage.outputTokens || 0, inputChunks);
  tokenUsage.subSessions = inputChunks.map((inputTokens, index) => {
    const cacheCreationTokens = cacheWriteChunks[index] || 0;
    const outputTokens = outputChunks[index] || 0;
    return {
      inputTokens,
      cacheCreationTokens,
      cacheReadTokens: cacheReadChunks[index] || 0,
      outputTokens,
      messageCount: null,
      peakContextUsage: getCumulativeContextInputTokens({ inputTokens, cacheCreationTokens }),
      peakOutputUsage: outputTokens,
      estimated: true,
      source: 'codex.compact-diagnostics',
      compactBoundaryBefore: index === 0 ? null : compactifications[index - 1] || null,
    };
  });
};
const recordCodexCompactification = (line, tokenUsage) => {
  if (!isSuccessfulCodexCompactRequestLine(line)) return;
  const timestamp = getCodexDiagnosticTimestamp(line);
  const conversationId = getCodexDiagnosticValue(line, 'conversation.id');
  const existing = tokenUsage.compactifications.find(compact => compact.timestamp === timestamp && compact.conversationId === conversationId);
  if (timestamp && existing) return;
  tokenUsage.compactifications.push({
    timestamp,
    preTokens: null,
    trigger: 'auto',
    source: 'codex.responses.compact',
    conversationId: conversationId || null,
  });
};
export const parseCodexDiagnosticLine = (line, tokenUsage) => {
  const contextLimit = getCodexDiagnosticInteger(line, 'context_window') ?? getCodexDiagnosticInteger(line, 'model_context_window');
  if (contextLimit !== null) tokenUsage.contextLimit = contextLimit;

  const autoCompactTokenLimit = getCodexDiagnosticInteger(line, 'auto_compact_token_limit') ?? getCodexDiagnosticInteger(line, 'model_auto_compact_token_limit');
  if (autoCompactTokenLimit !== null) tokenUsage.autoCompactTokenLimit = autoCompactTokenLimit;
  recordCodexCompactification(line, tokenUsage);
};

// Restrict evidence to this invocation, even when resuming an existing thread.
// Codex writes a compacted record and sometimes a companion event for the
// same boundary. Never add counts from overlapping sources.
export async function collectCodexBoundaries(usage, { codexHome, threadId, since }) {
  const boundaries = new Map();
  const events = new Map();
  const totals = [null];
  let malformed = false;
  let cumulative = null;
  let reason = 'rollout unavailable';
  try {
    const file = threadId && (await findCodexThreadRollout({ codexHome, threadId }));
    if (file && !file.endsWith('.zst')) {
      reason = 'no current rollout events';
      await forEachLogLine(file, line => {
        if (!line.trim()) return;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          malformed = true;
          return;
        }
        const time = Date.parse(row.timestamp);
        if (!Number.isFinite(time)) return;
        const payload = row.payload;
        if (row.type === 'event_msg' && payload?.type === 'token_count' && payload.info?.total_token_usage) {
          cumulative = payload.info.total_token_usage;
          if (time < since) totals[0] = cumulative;
        }
        if (time < since) return;
        reason = 'no recorded compactions in current rollout';
        if (row.type === 'compacted' || (row.type === 'event_msg' && payload?.type === 'context_compacted')) {
          const list = row.type === 'compacted' ? boundaries : events;
          list.set(time, { timestamp: row.timestamp, source: 'codex.rollout', usage: cumulative });
        }
      });
    }
  } catch {
    malformed = true;
  }
  if (malformed) reason = 'incomplete or unreadable rollout';
  // Repeated rows, companion events and diagnostics can all describe the
  // same compaction. Use one complete timeline, never their combined count.
  const rollout = [...(boundaries.size >= events.size ? boundaries : events).values()];
  if (rollout.length && rollout.length >= usage.compactifications.length) {
    usage.compactifications = rollout.map(({ timestamp, source }) => ({ timestamp, source }));
    totals.push(...rollout.map(row => row.usage), cumulative);
    const rows = totals.slice(1).map((end, i) => {
      const delta = key => {
        const start = i === 0 && totals[i] === null ? 0 : totals[i]?.[key];
        const finish = end?.[key];
        return Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(finish) && finish >= start ? finish - start : NaN;
      };
      const cacheReadTokens = delta('cached_input_tokens');
      const inputTokens = delta('input_tokens') - cacheReadTokens;
      const outputTokens = delta('output_tokens');
      return { inputTokens, cacheReadTokens, outputTokens, peakContextUsage: inputTokens, source: 'codex.rollout' };
    });
    if (!malformed && !usage.cacheWriteTokens && ['inputTokens', 'cacheReadTokens', 'outputTokens'].every(key => rows.every(row => Number.isSafeInteger(row[key]) && row[key] >= 0) && rows.reduce((sum, row) => sum + row[key], 0) === (usage[key] || 0))) {
      usage.subSessions = rows;
      usage.subSessionEvidence = 'Rollout boundaries and token deltas verified against turn totals';
      return;
    }
  }
  rebuildCodexSubSessionsFromCompactifications(usage);
  usage.subSessionEvidence = usage.compactifications.length ? `Estimated from ${usage.compactifications[0].source} boundaries (per-session token deltas unavailable)` : `Partial sub-session history (${reason}, no compact diagnostics)`;
}
