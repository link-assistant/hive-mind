#!/usr/bin/env node

import { performance } from 'node:perf_hooks';
import { sanitizeTerminalText } from '../../../logging/sanitize/credential-sanitization-core.mjs';
import { interruptibleDelay } from '../../../runtime/interruptible-sleep.mjs';
import { networkFailure } from '../../../network/policy.mjs';
import { networkRetryBudgetMs, networkMaxDelayMs } from '../../../network/retry-window.mjs';
import { hasNetworkEof, isTlsInterruption } from '../../../runtime/errors/transient-errors.mjs';
import { retryLimits } from '../../../config/config.mjs';
import { parseIntegerEnv } from '../../../config/env-config.mjs';
import { resolveAvailableCodexFallback, resolveConfiguredCodexFallbackModel, resolveDefaultFallbackModel, resolveModelId } from '../../../../models/index.mjs';
import { detectSubscriptionError, isEdgeBlockedResponse, isTransientAuthError } from '../../../limits/subscription-error.mjs';

const normalizeMessage = value => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value?.error?.message === 'string') return value.error.message;
  if (typeof value?.message === 'string') return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

const normalizeModelKey = value => {
  if (!value) return '';
  return String(value)
    .toLowerCase()
    .replace(/\[1m\]$/i, '')
    .trim();
};

// Issue #2169: HTTP status codes are only meaningful as errors when they appear in an
// HTTP-status context. A bare number in prose ("PR #524", "issue #523", "line 502") is
// not an error — matching it wrongly sent an entire successful session into a multi-hour
// retry loop (see docs/case-studies/issue-2169). `matchesHttpStatus` accepts:
//   "API Error: 502", "error code: 522", "status 504", "HTTP/1.1 520", "code=524"
//   "502 Bad Gateway", "524 A Timeout Occurred" (status followed by its canonical phrase)
const GATEWAY_STATUS_PHRASES = ['bad gateway', 'gateway timeout', 'gateway time-out', 'unknown error', 'web server is down', 'connection timed out', 'origin is unreachable', 'a timeout occurred'];
const HTTP_STATUS_PREFIX = String.raw`\b(?:http(?:s|/\d(?:\.\d)?)?\s*)?(?:api\s+)?(?:error|status(?:\s*code)?|code|response|returned|got)\s*(?:code\s*)?[:=#]?\s*`;
export const matchesHttpStatus = (lowerText, codePattern, phrases = []) => {
  if (!lowerText) return false;
  if (new RegExp(`${HTTP_STATUS_PREFIX}(?:${codePattern})\\b`).test(lowerText)) return true;
  if (new RegExp(`\\bhttp(?:/\\d(?:\\.\\d)?)?\\s*(?:status\\s*)?(?:${codePattern})\\b`).test(lowerText)) return true;
  if (phrases.length > 0 && new RegExp(`\\b(?:${codePattern})\\b[\\s,:;-]*(?:${phrases.join('|')})`).test(lowerText)) return true;
  return false;
};

export const classifyRetryableError = value => {
  let message, fault;
  try {
    message = normalizeMessage(value);
    fault = networkFailure(value);
  } catch {
    // A lazy SDK getter can throw. Never infer a safe replay from a partial error.
    return { message: 'Unreadable provider error', isRetryable: false, isCapacity: false, label: 'Invalid provider diagnostic' };
  }
  const lower = message.toLowerCase();
  if (['certificate', 'cancelled', 'proxy-authentication'].includes(fault.code)) return { message, isRetryable: false, isCapacity: false, label: fault.code };

  // Issue #2161: account/subscription-level blocks ("Your organization has
  // disabled Claude subscription access for Claude Code", "You do not have
  // access to Codex", revoked OAuth tokens, expired subscriptions, …). These are
  // terminal by nature: the credentials themselves are no longer accepted, so
  // neither a backoff nor a different model can recover — the run must stop and
  // the operator must restore access. isCapacity stays false so
  // maybeSwitchToFallbackModel() never burns a fallback hop on them.
  //
  // Checked first, because several of these messages contain words ("timed
  // out", "rate", "503") that later transient branches would otherwise claim.
  // detectSubscriptionError() itself excludes provider errors that are
  // explicitly described as temporary — see isTransientAuthError below.
  const subscriptionError = detectSubscriptionError(message);
  if (subscriptionError) {
    return { message, isRetryable: false, isCapacity: false, isSubscriptionError: true, subscriptionError, label: 'subscription access unavailable' };
  }

  // Issue #4053: a CDN/WAF challenge page ("API Error: 403 Attention Required! |
  // Cloudflare") is a property of the provider's edge, not of the account. It
  // cleared within minutes in the reported run, so it takes the transient path.
  if (isEdgeBlockedResponse(message)) {
    return { message, isRetryable: true, isCapacity: false, label: 'Provider edge/CDN block (HTTP 403 challenge page)' };
  }

  // Issue #2161: the counterpart — Claude Code's own wording marks this
  // authentication failure as temporary ("This may be a temporary network
  // issue, please try again"). Without an explicit branch it would fall through
  // to the non-retryable default and abort a run that a retry would have saved.
  // The `auth` guard keeps purely network-level members of that list (e.g.
  // "Temporary failure in name resolution") on their own, more specific branches
  // below — this branch only claims the *authentication* wordings.
  if (isTransientAuthError(lower) && lower.includes('auth')) {
    return { message, isRetryable: true, isCapacity: false, label: 'Transient authentication/network error' };
  }

  // Genuine model-specific capacity: the API explicitly tells us this *particular*
  // model is full and recommends trying a *different* model (e.g. Codex's
  // "Selected model is at capacity. Please try a different model."). Here a model
  // switch is the correct, API-recommended recovery, so isCapacity stays true.
  if (lower.includes('selected model is at capacity') || (lower.includes('at capacity') && lower.includes('try a different model'))) {
    return { message, isRetryable: true, isCapacity: true, label: 'Model capacity error' };
  }

  // Issue #1949: Transient server-wide overload (HTTP 529 / "overloaded_error"). The
  // Claude API surfaces this as a synthetic result message:
  //   "API Error: 529 Overloaded. This is a server-side issue, usually temporary —
  //    try again in a moment. If it persists, check https://status.claude.com."
  // This is NOT a model-specific capacity problem — Anthropic's own guidance is to
  // retry the *same* request after a short backoff (the message literally says "try
  // again in a moment"). Switching the requested `--model` to a fallback (e.g.
  // opus -> opus-4-7) is wrong here: it silently downgrades the user's chosen model
  // for a purely transient blip, and the fallback model lives behind the same
  // overloaded API anyway. Claude Code already exposes its own per-request fallback
  // via `--fallback-model` (wired in lib/agents/tools/claude.mjs), so we keep `--model` stable and
  // simply retry. Therefore isCapacity is false → retry with the same model.
  // Issue #2101: Codex may exhaust its internal WebSocket/HTTPS attempts and
  // surface only "We're currently experiencing high demand, which may cause
  // temporary errors." The terminal message omits both the preceding 503 and
  // the backend's concurrency_limit code, so it must be recognized directly.
  if (lower.includes('overloaded') || lower.includes('overloaded_error') || lower.includes('currently experiencing high demand') || lower.includes('is experiencing high load') || lower.includes('too many concurrent requests') || lower.includes('concurrency_limit') || matchesHttpStatus(lower, '529')) {
    return { message, isRetryable: true, isCapacity: false, label: 'API overload' };
  }

  if (lower.includes('request timed out') || lower.includes('timeout_error') || lower.includes('apitimeouterror') || lower.includes('no response from api') || lower === 'request_timeout') {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'Request timeout' };
  }

  if (lower.includes('stream disconnected before completion') || /response_?stream(?:_?connection_?failed|_?disconnected)|response_?too_?many_?failed_?attempts/i.test(lower)) {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'Stream disconnected before completion' };
  }

  // Issue #2023: Claude Code can close a stream-json process after tool output
  // (for example "Exit code 144") without emitting the terminal result event.
  // The session is still resumable; failing immediately loses in-progress work.
  if (lower.includes('claude stream ended without a terminal result event')) {
    return { message, isRetryable: true, isCapacity: false, label: 'Claude stream ended without terminal result' };
  }

  // Issue #1937: Stream idle timeout. When the Anthropic streaming response stalls
  // (no bytes for the SDK's idle window) after the model has already emitted part of
  // its answer, the Claude CLI aborts the turn and surfaces a synthetic assistant /
  // result message:
  //   "API Error: Stream idle timeout - partial response received"
  // This is a transient network/streaming stall (a slow or stuck server-sent-events
  // socket), not a request-content error, so the session is still valid and safe to
  // resume. Before this branch classifyRetryableError() did not recognise it, so
  // isRetryable was false and the whole solve session aborted with exit code 1 even
  // though `--resume <sessionId>` could continue with the same context. Switching
  // models does not help (the stall is in the response stream, not model capacity),
  // so isCapacity is false → retry with the session preserved after a backoff.
  if (lower.includes('stream idle timeout') || (lower.includes('idle timeout') && lower.includes('partial response'))) {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'Stream idle timeout (partial response)' };
  }

  // Issue #1881: Transient socket / network disconnects from the SDK's underlying fetch.
  // When the HTTP(S)/streaming socket drops mid-request, the Claude/Codex CLI surfaces a
  // synthetic assistant message such as:
  //   "API Error: The socket connection was closed unexpectedly. For more information,
  //    pass `verbose: true` in the second argument to fetch()"
  // These are network-level failures (QUIC/TCP resets, idle-socket teardown, proxy/VPN
  // interruptions, undici socket hang-ups), not request-content errors, so they are safe
  // to retry with the session preserved (--resume). Without this branch the whole solve
  // session aborts on a single dropped socket.
  // Upstream: anthropics/claude-code#48837, #51107, #54287, #60133.
  if (hasNetworkEof(message) || lower.includes('socket connection was closed unexpectedly') || lower.includes('socket hang up') || lower.includes('econnreset') || lower.includes('connection reset') || lower.includes('network connection lost') || lower.includes('connection error') || lower.includes('fetch failed')) {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'Socket/connection closed unexpectedly' };
  }

  // Issue #1955: Transient DNS resolution failures. When the local resolver, the
  // upstream DNS, or the network briefly drops, Node's undici/fetch (and the Codex
  // CLI's reqwest stack) surface the failure with one of these signatures:
  //   getaddrinfo ENOTFOUND api.openai.com / getaddrinfo EAI_AGAIN api.github.com /
  //   "Temporary failure in name resolution" / "dns error" / "failed to lookup
  //   address information". These are 100% temporary — the host is not gone, name
  //   resolution simply failed for a moment — so the same request is safe to retry
  //   after a backoff. Switching models does not help (it is a network-layer fault),
  //   so isCapacity is false.
  // NOTE: deliberately scoped to real resolver error tokens so it never matches
  // unrelated text that merely contains the word "lookup" (e.g. the echoed fixture
  // line "Network lookup skipped in fixture" from issue #1955, which is not an error
  // at all).
  if (lower.includes('enotfound') || lower.includes('eai_again') || lower.includes('temporary failure in name resolution') || lower.includes('getaddrinfo') || lower.includes('dns error') || lower.includes('failed to lookup address information') || lower.includes('name or service not known')) {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'DNS resolution failure' };
  }

  // Issue #1955: Transient connection-level network failures from the OS/socket
  // layer — the peer is unreachable or refused the connection for a moment, or a
  // connect/read timed out. These are temporary (load balancer rotating, a node
  // briefly down, a VPN/proxy hiccup, a flaky link) and the identical request
  // typically succeeds on retry. Covers Node libuv error codes and their textual
  // equivalents. ETIMEDOUT/"timed out" here is the connection/socket timeout
  // (distinct from the API-level "request timed out" handled above).
  if (lower.includes('etimedout') || lower.includes('connection timed out') || lower.includes('econnrefused') || lower.includes('connection refused') || lower.includes('ehostunreach') || lower.includes('no route to host') || lower.includes('enetunreach') || lower.includes('network is unreachable') || lower.includes('epipe') || lower.includes('eai_fail') || isTlsInterruption(lower)) {
    return { message, isRetryable: true, isCapacity: false, network: true, label: 'Transient network connection failure' };
  }

  // Issue #1955: Transient HTTP gateway / proxy errors (502 Bad Gateway, 504 Gateway
  // Timeout) and Cloudflare's edge family (520 Unknown Error, 521 Web Server Is Down,
  // 522 Connection Timed Out, 523 Origin Is Unreachable, 524 A Timeout Occurred).
  // These come from an intermediary (CDN/proxy/load balancer), not from a request the
  // client got wrong, and clear on their own — OpenAI/Anthropic/GitHub all front their
  // APIs with such proxies. Safe to retry the same request after a backoff.
  // Issue #2169: the bare `/\b52[0-4]\b/` test used here before matched ANY standalone
  // 520-524 in the text, so an agent's own success summary — "PR #524", "issue #523",
  // "(`463c5ca`, PR #522)" — was classified as a gateway error and retried for hours.
  // The number now has to appear in an HTTP-status context ("error code: 522",
  // "API Error: 502", "HTTP 504") or next to the status' canonical phrase.
  if (lower.includes('502 bad gateway') || lower.includes('bad gateway') || lower.includes('504 gateway timeout') || lower.includes('gateway time-out') || lower.includes('gateway timeout') || matchesHttpStatus(lower, '502|504|52[0-4]', GATEWAY_STATUS_PHRASES)) {
    return { message, isRetryable: true, isCapacity: false, label: 'Gateway error (502/504/52x)' };
  }

  // Issue #1834: Corrupted extended-thinking blocks. When extended thinking is combined with tool
  // use, Claude Code can persist a thinking block to the session transcript with the `thinking`
  // text emptied to "" while retaining the original `signature`. On resume/continue the block is
  // replayed as `{ type: 'thinking', thinking: '', signature: <original> }`; the API validates the
  // signature against the (now empty) text and rejects every subsequent turn with:
  //   400 ... `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be
  //   modified. These blocks must remain as they were in the original response.
  // The session is therefore permanently un-resumable — retrying with --resume always fails. The
  // only recovery is to discard the session and start fresh (equivalent to `/clear`), so this is
  // flagged with `requiresFreshSession` rather than the plain `isRetryable` retry-with-resume path.
  // Upstream: https://github.com/anthropics/claude-code/issues/63147
  if ((lower.includes('thinking') || lower.includes('redacted_thinking')) && lower.includes('cannot be modified')) {
    return { message, isRetryable: false, isCapacity: false, requiresFreshSession: true, label: 'Corrupted thinking blocks (un-resumable session)' };
  }

  // Issue #1924: Server-side temporary rate limiting (HTTP 429), distinct from an
  // account usage/quota limit. The Claude CLI surfaces this as a synthetic
  // assistant/result message and an api_error_status of 429:
  //   "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited"
  // The response carries `x-should-retry: true` and the stream emits a
  // `rate_limit_event` with `status: "rejected"`. Because the message explicitly
  // says "not your usage limit", it is NOT a usage-limit reset-time situation and
  // must NOT be routed through detectUsageLimit() (there is no reset time to wait
  // for). It is a transient throttle that clears on its own, so it is safe to
  // retry with the session preserved (--resume) after a backoff. Switching models
  // does not help (the throttle is request-rate, not model capacity), so
  // isCapacity is false.
  if (lower.includes('temporarily limiting requests') || (lower.includes('rate limited') && lower.includes('not your usage limit')) || lower.includes('rate_limit_error') || lower === 'rate_limit_exceeded' || (lower.includes('rate_limit') && lower.includes('429'))) {
    return { message, isRetryable: true, isCapacity: false, label: 'Server rate limited (429)' };
  }

  // Issue #1955: broadened to also catch the bare "503 Service Unavailable" that
  // GitHub/OpenAI/Anthropic return when a backend is briefly saturated — a
  // transient, self-clearing condition, safe to retry with the same request.
  // Issue #2169: `matchesHttpStatus` accepts the status only next to an error-ish prefix
  // ("api error: 503", "status code: 503"), never a bare number in prose.
  if (lower.includes('503 service unavailable') || lower.includes('service unavailable') || matchesHttpStatus(lower, '503') || (lower.includes('503') && (lower.includes('upstream connect error') || lower.includes('remote connection failure')))) {
    return { message, isRetryable: true, isCapacity: false, label: '503 network error' };
  }

  if (lower.includes('internal server error') || /internal_?server_?error/.test(lower) || lower === 'api_error' || lower === 'server_error' || lower === 'internal_error' || matchesHttpStatus(lower, '500')) {
    return { message, isRetryable: true, isCapacity: false, label: 'Internal server error (500)' };
  }

  if (fault.retry && !['service', 'throttled'].includes(fault.code)) return { message, isRetryable: true, isCapacity: false, network: true, label: 'Interrupted provider transport' };
  return { message, isRetryable: false, isCapacity: false, label: null };
};

// Issue #2169: `minDelayMs` is the floor for the transient-API-error paths ("with minimum of
// 3 minutes"). It defaults to 0 so the deliberately fast paths — capacity retries (15s), a
// model switch (5s), stream startup/activity timeouts (30s) — keep their short delays.
export const getRetryDelayMs = ({ retryCount, initialDelayMs = retryLimits.initialTransientErrorDelayMs, maxDelayMs = retryLimits.maxTransientErrorDelayMs, minDelayMs = 0 } = {}) => {
  const backoff = Math.min(initialDelayMs * Math.pow(retryLimits.retryBackoffMultiplier, retryCount), maxDelayMs);
  return Math.max(backoff, Math.min(minDelayMs, maxDelayMs));
};

// Issue #2169: diagnosing a *mis*classification from the log used to be impossible — the retry
// line printed only the first 200 characters of the message, while the token that actually made
// the classifier fire ("PR #524", 1.6 KB later) was never shown. This renders the evidence for a
// classification: how long the message was and the ±40-character context around every HTTP-status
// -looking token in it, so the next false positive is diagnosable from a single verbose log line.
export const describeClassificationEvidence = (message, label = null, { maxMatches = 3, contextChars = 40 } = {}) => {
  const text = sanitizeTerminalText(String(message ?? ''));
  const parts = [`label=${JSON.stringify(label === null ? null : sanitizeTerminalText(String(label)))}`, `messageChars=${text.length}`];
  const matches = [];
  for (const match of text.matchAll(/\b(?:4\d{2}|5\d{2})\b/g)) {
    const start = Math.max(0, match.index - contextChars);
    const end = Math.min(text.length, match.index + match[0].length + contextChars);
    matches.push(`@${match.index} ${JSON.stringify(text.slice(start, end).replace(/\s+/g, ' '))}`);
    if (matches.length >= maxMatches) break;
  }
  parts.push(matches.length > 0 ? `statusTokens=[${matches.join(', ')}]` : 'statusTokens=[]');
  return parts.join(' ');
};

// Issue #2169: human-readable duration for retry logs — "45s", "12 min", "3h 15m", "12h".
export const formatRetryDuration = ms => {
  if (!Number.isFinite(ms)) return 'unlimited';
  if (ms < 60000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const totalMinutes = Math.round(ms / 60000);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
};

// Issue #2169: a provider outage can last many hours. The retry loops used to stop after a
// fixed number of attempts (10), which — with the old 2 min → 30 min backoff — gave up after
// ~3.5 hours. The budget below turns "how long do we keep trying" into the primary knob: retries
// continue while the *next* backoff still fits inside `budgetMs` (default 12 h), measured from
// the first retry of a continuous outage. Provider progress resets the window; productive
// task execution must not spend the outage budget. The caller's absolute run deadline, when
// supplied, applies across outages. Retry counts remain runaway backstops.
//
// Usage inside a tool's retry loop (the budget object lives outside `executeWithRetry` so it
// survives the recursive calls):
//   const budget = createTransientRetryBudget();
//   const decision = budget.evaluate({ retryCount, maxRetries, initialDelayMs, maxDelayMs, minDelayMs });
//   if (decision.allowed) { budget.grant(); ...wait decision.delayMs... } else { fail(decision) }
export const createTransientRetryBudget = ({ budgetMs: explicitBudget, deadlineAtMs = parseIntegerEnv('HIVE_MIND_DEADLINE_AT_MS', null), now = () => Date.now() } = {}) => {
  const apiBudget = explicitBudget ?? retryLimits.transientErrorRetryBudgetMs;
  let budgetMs = apiBudget;
  let latest = 0;
  const clock = () => {
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0) return NaN;
    latest = Math.max(latest, time);
    return latest;
  };
  let startedAt = null;
  let retriesGranted = 0;
  let recoveries = 0;
  const elapsedMs = (time = clock()) => (startedAt === null ? 0 : Math.max(0, time - startedAt));
  const remainingMs = (time = clock()) => (budgetMs > 0 ? Math.max(0, budgetMs - elapsedMs(time)) : Infinity);
  return {
    get budgetMs() {
      return budgetMs;
    },
    elapsedMs,
    remainingMs,
    get retriesGranted() {
      return retriesGranted;
    },
    // Number of outages ended by provider progress; lets helpers sharing this budget reset themselves (#4053).
    get recoveries() {
      return recoveries;
    },
    // Genuine provider progress ends the previous continuous outage (#3831).
    recordProgress() {
      const wasRetrying = startedAt !== null;
      if (wasRetrying) recoveries += 1;
      startedAt = null;
      retriesGranted = 0;
      return wasRetrying;
    },
    // Starts the clock on the first granted retry and counts it.
    grant() {
      if (startedAt === null) startedAt = clock();
      retriesGranted += 1;
    },
    evaluate({ network = false, retryCount = 0, maxRetries = retryLimits.maxTransientErrorRetries, initialDelayMs, maxDelayMs, minDelayMs = 0 } = {}) {
      budgetMs = network ? (explicitBudget ?? networkRetryBudgetMs()) : apiBudget;
      const time = clock();
      const valid = value => Number.isSafeInteger(value) && value >= 0;
      if (![time, budgetMs, retryCount, maxRetries, minDelayMs].every(valid) || (deadlineAtMs !== null && !valid(deadlineAtMs)) || [initialDelayMs, maxDelayMs].some(delay => delay !== undefined && !valid(delay))) {
        return { allowed: false, reason: 'invalid' };
      }
      const backoff = getRetryDelayMs({ retryCount, initialDelayMs, maxDelayMs, minDelayMs });
      const delayMs = network ? Math.min(backoff, networkMaxDelayMs()) : backoff;
      if (!Number.isFinite(delayMs)) return { allowed: false, reason: 'invalid' };
      const base = { delayMs, elapsedMs: elapsedMs(time), remainingMs: remainingMs(time), budgetMs, retryCount, maxRetries };
      if (retryCount >= maxRetries) return { ...base, allowed: false, reason: 'count' };
      // A wait ending at the deadline also leaves no time for the next attempt.
      if (deadlineAtMs !== null && delayMs >= deadlineAtMs - time) return { ...base, allowed: false, reason: 'deadline', deadlineRemainingMs: Math.max(0, deadlineAtMs - time) };
      // Never start a wait that would run past the budget window.
      if (delayMs > base.remainingMs || (network && (budgetMs === 0 || delayMs === base.remainingMs))) return { ...base, allowed: false, reason: 'budget' };
      return { ...base, allowed: true, reason: null };
    },
    // One-line explanation for the "giving up" log, e.g.
    // "retry budget of 12h exhausted after 26 retries over 11h 45m".
    describeExhaustion(decision) {
      if (decision?.reason === 'invalid') return 'invalid retry limits, clock or attempt count';
      if (decision?.reason === 'deadline') return `${formatRetryDuration(decision.delayMs)} retry delay would reach or pass the run deadline (${formatRetryDuration(decision.deadlineRemainingMs)} left)`;
      const spent = formatRetryDuration(decision?.elapsedMs ?? elapsedMs());
      if (decision?.reason === 'count') return `retry limit of ${decision.maxRetries} attempts reached after ${spent} (budget ${formatRetryDuration(budgetMs)})`;
      return `retry budget of ${formatRetryDuration(budgetMs)} exhausted after ${decision?.retryCount ?? retriesGranted} retries over ${spent}`;
    },
    // Progress suffix for each retry log line, e.g. "budget 25 min/12h used".
    describeProgress() {
      return budgetMs > 0 ? `budget ${formatRetryDuration(elapsedMs())}/${formatRetryDuration(budgetMs)} used` : 'budget disabled';
    },
  };
};

export const waitWithCountdown = async (delayMs, log) => {
  // One interruptible timer at a time. Await logging so shutdown and logger
  // failures cannot leave a detached interval or an unhandled rejection.
  const end = performance.now() + delayMs;
  let remaining = delayMs;
  while (remaining > 60000) {
    await interruptibleDelay(60000);
    remaining = end - performance.now();
    if (remaining > 0) await log(`⏳ ${Math.ceil(remaining / 60000)} min remaining...`);
    remaining = end - performance.now();
  }
  if (remaining >= 0) await interruptibleDelay(remaining);
};

// Issue #2037 (review): Support a *multi-level* fallback chain (e.g.
// gpt-5.6-sol -> gpt-5.6-terra -> gpt-5.6-luna -> gpt-5.5 -> gpt-5.4) so repeated
// capacity errors keep stepping to the next-closest model instead of getting stuck
// on the first fallback. `configuredFallbackModel` (from --fallback-model, or the
// default resolved once at config time) is honoured only while it still differs from
// the current model; once the run has already switched onto it, we resolve the next
// hop from the default chain of the *current* model. An explicitly user-pinned
// fallback (`explicit: true`) is never walked past — the user chose that model on
// purpose, so it stays put.
//
// Issue #2840: `actualModel` is the model the tool itself reported running for
// `currentModel` (e.g. Claude's `system/init` says `claude-opus-5-5` for the rolling
// `opus` alias). When known, the chain steps down from what actually ran rather than
// from the bundled guess of what the alias means, so no generation is skipped.
export const resolveConfiguredFallbackModel = ({ tool, currentModel, configuredFallbackModel = undefined, explicit = false, actualModel = null, codexProvider = null, codexAvailableModels = null, previousModels = [] } = {}) => {
  // A user-pinned fallback (--fallback-model) is honoured as-is and never walked
  // past: the user chose that exact model on purpose. Return it while it still
  // differs from the current model; once the run is already on it, stop switching.
  if (explicit && configuredFallbackModel) {
    const current = normalizeModelKey(codexProvider ? currentModel : resolveModelId(currentModel, tool));
    const configured = normalizeModelKey(codexProvider ? configuredFallbackModel : resolveModelId(configuredFallbackModel, tool));
    if (configured && configured !== current) return configuredFallbackModel;
    return null;
  }
  if (codexProvider) return resolveConfiguredCodexFallbackModel(codexProvider, currentModel, [...previousModels, actualModel]);
  if (tool === 'codex' && codexAvailableModels) return (actualModel && resolveAvailableCodexFallback(actualModel, codexAvailableModels)) || resolveAvailableCodexFallback(currentModel, codexAvailableModels);
  // Otherwise resolve the next hop from the default chain of the *current* model,
  // so repeated capacity errors walk the whole chain
  // (e.g. gpt-5.6-sol -> gpt-5.6-terra -> gpt-5.6-luna -> gpt-5.5 -> gpt-5.4).
  // The auto-set argv.fallbackModel is intentionally ignored here — it only ever
  // holds the first default hop and would otherwise pin the chain to one step.
  return (actualModel && resolveDefaultFallbackModel(tool, actualModel)) || resolveDefaultFallbackModel(tool, currentModel);
};

// Issue #1949: Render a model alias together with the full ID it resolves to, e.g.
// "opus (claude-opus-4-8)". Earlier the warning printed only the bare alias, so a
// message like "Switching to fallback model: opus -> opus-4-7" was ambiguous (what
// does "opus" actually map to?). Showing both removes that ambiguity. When the alias
// already equals its resolved ID (or cannot be resolved) we just print the alias.
export const formatModelWithResolvedId = (model, tool) => {
  if (!model) return String(model);
  const resolved = resolveModelId(model, tool);
  if (!resolved || normalizeModelKey(resolved) === normalizeModelKey(model)) return String(model);
  return `${model} (${resolved})`;
};

// Issue #1949: Shared verbose "execution context" logger. Extracted from
// lib/agents/tools/claude.mjs so the per-tool retry loops can emit a consistent pre-run summary
// (resolved model, working dir, branch, prompt sizes, feedback) without each file
// duplicating the block. The model line uses formatModelWithResolvedId so the alias
// and its full ID are always shown together (e.g. "opus (claude-opus-4-8)").
export const logExecutionContext = async ({ log, model, tool, tempDir, branchName, promptLength, systemPromptLength, feedbackLines } = {}) => {
  if (typeof log !== 'function') return;
  await log(`   Model: ${formatModelWithResolvedId(model, tool)}`, { verbose: true });
  await log(`   Working directory: ${tempDir}`, { verbose: true });
  await log(`   Branch: ${branchName}`, { verbose: true });
  await log(`   Prompt length: ${promptLength} chars`, { verbose: true });
  await log(`   System prompt length: ${systemPromptLength} chars`, { verbose: true });
  const feedbackCount = feedbackLines && feedbackLines.length > 0 ? feedbackLines.length : 0;
  await log(feedbackCount > 0 ? `   Feedback info included: Yes (${feedbackCount} lines)` : '   Feedback info included: No', { verbose: true });
};

export const maybeSwitchToFallbackModel = async ({ tool, argv, log, errorMessage, actualModel = null } = {}) => {
  const fallbackModel = resolveConfiguredFallbackModel({
    tool,
    currentModel: argv?.model,
    configuredFallbackModel: argv?.fallbackModel,
    explicit: argv?._fallbackModelExplicit === true,
    actualModel,
    codexProvider: argv?._codexProvider,
    codexAvailableModels: argv?._codexAvailableModels,
    previousModels: argv?._codexPreviousModels,
  });

  const classification = classifyRetryableError(errorMessage);

  // Issue #1949: Only switch the requested `--model` for genuine model-specific
  // capacity errors where the API itself recommends a different model. Transient,
  // retryable conditions (overload/529, timeouts, rate limits, socket drops, …) are
  // classified with isCapacity=false and must retry the *same* model — Claude Code's
  // own `--fallback-model` handles per-request fallback for those without us mutating
  // the user's chosen model.
  if (!fallbackModel || !classification.isCapacity || !argv?.model) {
    if (typeof log === 'function' && classification.isRetryable && !classification.isCapacity) {
      await log(`   Keeping requested model ${formatModelWithResolvedId(argv?.model, tool)} (transient ${classification.label || 'error'} — no fallback switch, Issue #1949)`, { verbose: true });
    }
    return { switched: false, fallbackModel, reason: classification.label };
  }

  const currentResolvedModel = normalizeModelKey(argv._codexProvider ? argv.model : resolveModelId(argv.model, tool));
  const fallbackResolvedModel = normalizeModelKey(argv._codexProvider ? fallbackModel : resolveModelId(fallbackModel, tool));
  if (!fallbackResolvedModel || currentResolvedModel === fallbackResolvedModel) {
    return { switched: false, fallbackModel, reason: classification.label };
  }

  const previousModel = argv.model;
  if (argv._codexProvider) (argv._codexPreviousModels ??= []).push(previousModel, actualModel);
  argv.model = fallbackModel;
  // Issue #2037 (review): record the model we actually switched to as the current
  // fallback target. For a multi-hop chain (sol -> terra -> luna -> ...) this keeps
  // argv.fallbackModel pointing at the model that is now running, so the PR comment
  // correctly reports it as the automatic capacity fallback. An explicit user pin
  // already equals `fallbackModel` here, so this is a no-op in that case.
  argv.fallbackModel = fallbackModel;

  if (typeof log === 'function') {
    // Issue #1949: show the resolved full model IDs so the switch is unambiguous,
    // e.g. "opus (claude-opus-4-8) -> opus-4-7 (claude-opus-4-7)".
    // Issue #2840: name the model that actually ran when the tool reported a different one.
    const actualSuffix = actualModel && normalizeModelKey(actualModel) !== currentResolvedModel ? ` [actually ran ${actualModel}]` : '';
    await log(`🔀 Switching to fallback model: ${formatModelWithResolvedId(previousModel, tool)}${actualSuffix} -> ${formatModelWithResolvedId(fallbackModel, tool)}`, { level: 'warning' });
  }

  return {
    switched: true,
    fallbackModel,
    previousModel,
    reason: classification.label,
  };
};

// Issue #2037 (review): Unified retry planner shared by every tool's retry loop.
// On a genuine "model is at capacity" error it first retries the *originally
// requested* model up to `capacityRetriesBeforeFallback` times with exponential
// backoff — capacity errors are often short-lived, so the preferred model gets
// several chances before we downgrade. Only once those same-model retries are
// exhausted does it switch to the next-closest fallback model (fast 5s retry).
// Non-capacity transient errors keep the current model and use the caller's
// standard backoff, exactly as before.
//
// The same-model capacity retry count is stored on `argv._capacityRetryCount` so it
// survives the recursive executeWithRetry calls without each tool tracking extra
// state. It resets to 0 whenever we actually switch models, so every model in the
// fallback chain gets its own batch of same-model retries before stepping down.
export const prepareRetryAfterError = async ({ tool, argv, log, errorMessage, retryCount, initialDelayMs, maxDelayMs, minDelayMs = 0, actualModel = null } = {}) => {
  const classification = classifyRetryableError(errorMessage);
  const isCapacity = classification.isCapacity === true && !!argv?.model;
  const capacityRetryCount = argv?._capacityRetryCount || 0;

  if (isCapacity && capacityRetryCount < retryLimits.capacityRetriesBeforeFallback) {
    if (argv) argv._capacityRetryCount = capacityRetryCount + 1;
    const delay = getRetryDelayMs({
      retryCount: capacityRetryCount,
      initialDelayMs: retryLimits.initialCapacityRetryDelayMs,
      maxDelayMs: retryLimits.maxCapacityRetryDelayMs,
    });
    if (typeof log === 'function') {
      await log(`   Model ${formatModelWithResolvedId(argv.model, tool)} at capacity — retrying same model (attempt ${capacityRetryCount + 1}/${retryLimits.capacityRetriesBeforeFallback}) before falling back`, { level: 'warning' });
    }
    return { delay, switched: false };
  }

  const switchResult = await maybeSwitchToFallbackModel({ tool, argv, log, errorMessage, actualModel });
  // A model switch starts a fresh batch of same-model retries for the new model.
  if (switchResult?.switched && argv) argv._capacityRetryCount = 0;
  const delay = switchResult?.switched ? retryLimits.modelSwitchRetryDelayMs : getRetryDelayMs({ retryCount, initialDelayMs, maxDelayMs, minDelayMs });
  return { delay, switched: switchResult?.switched === true };
};

// Shared by process/stream exception paths: preserve the same policy and session
// as an explicit provider error instead of terminating on a transient transport.
export const retryTransientFailure = async ({ tool, retryableError, sessionId, argv, log, budget, retryCount, waitForRetryDelay = waitWithCountdown }) => {
  if (!retryableError.isRetryable) return false;
  const isRequestTimeout = retryableError.label === 'Request timeout';
  const options = {
    network: retryableError.network,
    retryCount,
    maxRetries: isRequestTimeout ? retryLimits.maxRequestTimeoutRetries : retryLimits.maxTransientErrorRetries,
    initialDelayMs: isRequestTimeout ? retryLimits.initialRequestTimeoutDelayMs : retryLimits.initialTransientErrorDelayMs,
    maxDelayMs: isRequestTimeout ? retryLimits.maxRequestTimeoutDelayMs : retryLimits.maxTransientErrorDelayMs,
    minDelayMs: retryLimits.minTransientErrorDelayMs,
  };
  const decision = budget.evaluate(options);
  if (!decision.allowed) {
    await log(`\n\n❌ ${retryableError.label} persisted: ${budget.describeExhaustion(decision)}`, { level: 'error' });
    return false;
  }
  budget.grant();
  if (sessionId && !argv.resume) argv.resume = sessionId;
  const plan = await prepareRetryAfterError({ tool, argv, log, errorMessage: retryableError.message, ...options });
  const delay = Math.min(plan.delay, decision.delayMs);
  const delayLabel = delay >= 60000 ? `${Math.round(delay / 60000)} min` : `${Math.round(delay / 1000)}s`;
  await log(`\n⚠️ ${retryableError.label} detected. Retry ${retryCount + 1} in ${delayLabel}${argv.resume ? ' (resume requested)' : ''} (${budget.describeProgress()})...`, { level: 'warning' });
  await waitForRetryDelay(delay, log);
  await log('\n🔄 Retrying now...');
  return true;
};

export default {
  classifyRetryableError,
  matchesHttpStatus,
  getRetryDelayMs,
  describeClassificationEvidence,
  formatRetryDuration,
  createTransientRetryBudget,
  waitWithCountdown,
  resolveConfiguredFallbackModel,
  maybeSwitchToFallbackModel,
  prepareRetryAfterError,
  retryTransientFailure,
  formatModelWithResolvedId,
  logExecutionContext,
};
