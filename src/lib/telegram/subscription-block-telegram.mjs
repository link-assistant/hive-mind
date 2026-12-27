// Issue #2161: Telegram surface for subscription/account-access blocks.
//
// `/solve` prints a SUBSCRIPTION_BLOCKED_MARKER report into the session log when
// the provider reports unavailable tool access (inactive subscription, org
// policy, revoked ChatGPT/Codex entitlement, ...). The session
// monitor captures that log, so the same block can be replayed into the Telegram
// completion message without any extra plumbing between processes.

import { SUBSCRIPTION_BLOCKED_MARKER } from '../limits/subscription-error.mjs';
import { lt } from '../limits/i18n.mjs';

const MAX_MESSAGE_LENGTH = 400;
const MAX_GUIDANCE_STEPS = 4;
const LEGACY_SUBSCRIPTION_MARKER = '🚫 SUBSCRIPTION/ACCESS BLOCKED';
const SUBSCRIPTION_MARKERS = [SUBSCRIPTION_BLOCKED_MARKER, LEGACY_SUBSCRIPTION_MARKER];
const CAPTURED_LOG_PREFIX = /^\[[^\]\r\n]+\]\s+\[(?:ERROR|WARNING|WARN|INFO|STDOUT|STDERR|VERBOSE|DEBUG)\]\s?/;

const truncate = (value, limit = MAX_MESSAGE_LENGTH) => {
  const text = String(value || '').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
};

const stripPrefix = (line, prefix) => line.slice(line.indexOf(prefix) + prefix.length).trim();
const stripCapturedLogPrefix = line => line.replace(CAPTURED_LOG_PREFIX, '');

/**
 * Parse the last SUBSCRIPTION_BLOCKED_MARKER report out of a captured session log.
 *
 * The report is emitted by formatSubscriptionErrorReport(); every line after the
 * marker line is indented, so the block ends at the first non-indented line.
 *
 * @param {string} logText
 */
export function parseSubscriptionBlockFromLog(logText, { expectedTool = null } = {}) {
  if (!logText || typeof logText !== 'string') return null;
  if (!SUBSCRIPTION_MARKERS.some(marker => logText.includes(marker))) return null;

  const lines = logText.split('\n');
  // Walk backwards: the richest report (from /solve) is the last one printed.
  // A marker is valid only at the start of a captured log payload. This rejects
  // JSON, diffs, prompts and prior logs quoted by the current tool.
  let markerIndex = -1;
  let matchedMarker = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const payload = stripCapturedLogPrefix(lines[i]);
    const marker = SUBSCRIPTION_MARKERS.find(candidate => payload.startsWith(candidate));
    if (marker) {
      markerIndex = i;
      matchedMarker = marker;
      break;
    }
  }
  if (markerIndex === -1) return null;

  const headlineLine = stripCapturedLogPrefix(lines[markerIndex]);
  const headline = stripPrefix(headlineLine, matchedMarker).replace(/^—\s*/, '');
  const separator = headline.indexOf(':');
  const parsed = {
    tool: separator > 0 ? headline.slice(0, separator).trim() : null,
    label: separator > 0 ? headline.slice(separator + 1).trim() : headline || null,
    message: null,
    code: null,
    apiErrorType: null,
    reason: null,
    guidance: [],
    committed: null,
    resumeCommand: null,
    noResetTime: false,
    retried: null, // Issue #4053: "N time(s) over X; …" when the error was re-checked before stopping
    statusPage: null,
  };

  if (expectedTool && String(parsed.tool || '').toLowerCase() !== String(expectedTool).toLowerCase()) return null;

  for (let i = markerIndex + 1; i < lines.length; i += 1) {
    const raw = stripCapturedLogPrefix(lines[i]);
    if (!raw.trim()) continue;
    if (!/^\s{3}/.test(raw)) break; // end of the indented report block
    const line = raw.trim();
    if (line.startsWith('Provider said:')) parsed.message = stripPrefix(line, 'Provider said:');
    else if (line.startsWith('Error code:')) parsed.code = stripPrefix(line, 'Error code:');
    else if (line.startsWith('HTTP status:')) parsed.code = `HTTP ${stripPrefix(line, 'HTTP status:')}`;
    else if (line.startsWith('Error type:')) parsed.apiErrorType = stripPrefix(line, 'Error type:');
    else if (line.startsWith('Retried:')) parsed.retried = stripPrefix(line, 'Retried:');
    else if (line.startsWith('Status page:')) parsed.statusPage = stripPrefix(line, 'Status page:');
    else if (line.startsWith('Why this stops the run:')) parsed.reason = stripPrefix(line, 'Why this stops the run:');
    else if (line.startsWith('This is NOT a usage limit')) parsed.noResetTime = true;
    else if (line.startsWith('•')) parsed.guidance.push(line.slice(1).trim());
    else if (line.startsWith('💾')) parsed.committed = true;
    else if (line.startsWith('⚠️')) parsed.committed = false;
    else if (line.startsWith('▶️')) parsed.resumeCommand = stripPrefix(line, ':');
  }

  return parsed;
}

/**
 * Render the parsed block as a Telegram extraSection (title + fenced body), the
 * same shape formatDiskDiagnosticsBlock() uses.
 *
 * @returns {string} empty string when there is nothing to show
 */
export function formatSubscriptionBlockedSection(parsed, { locale = null } = {}) {
  if (!parsed) return '';
  const options = locale ? { locale } : {};
  const body = [];

  const label = parsed.label || lt('subscription_blocked_title', {}, options);
  body.push(parsed.tool ? `${parsed.tool}: ${label}` : label);
  if (parsed.message) body.push(`${lt('subscription_blocked_provider', {}, options)}: ${truncate(parsed.message)}`);
  if (parsed.code) body.push(`${lt('subscription_blocked_code', {}, options)}: ${parsed.code}`);
  if (parsed.apiErrorType) body.push(`${lt('subscription_blocked_error_type', {}, options)}: ${parsed.apiErrorType}`);
  if (parsed.reason) body.push(`${lt('subscription_blocked_reason', {}, options)}: ${parsed.reason}`);
  if (parsed.retried) body.push(`${lt('subscription_blocked_retried', {}, options)}: ${truncate(parsed.retried, 200)}`);
  if (parsed.statusPage) body.push(`${lt('subscription_blocked_status', {}, options)}: ${truncate(parsed.statusPage, 300)}`);
  if (parsed.retried) body.push(lt('subscription_blocked_rechecked', {}, options));
  else if (parsed.noResetTime) body.push(lt('subscription_blocked_note', {}, options));
  if (parsed.guidance.length) {
    body.push('');
    body.push(`${lt('subscription_blocked_steps', {}, options)}:`);
    for (const step of parsed.guidance.slice(0, MAX_GUIDANCE_STEPS)) body.push(`  • ${step}`);
  }
  if (parsed.committed === true) {
    body.push('');
    body.push(lt('subscription_blocked_preserved', {}, options));
  }
  if (parsed.resumeCommand) {
    body.push('');
    body.push(`${lt('subscription_blocked_resume', {}, options)}: ${parsed.resumeCommand}`);
  }

  return `⚠️ ${lt('subscription_blocked_title', {}, options)}\n\`\`\`\n${body.join('\n')}\n\`\`\``;
}

export default {
  parseSubscriptionBlockFromLog,
  formatSubscriptionBlockedSection,
};
