/**
 * Subscription / account-access error detection for AI CLI tools.
 *
 * Issue #2161: a `/solve` run died after 4h11m and $31.39 of work with nothing
 * but the generic line
 *
 *   ❌ CLAUDE execution failed with Your organization has disabled Claude
 *      subscription access for Claude Code · Use an Anthropic API key instead,
 *      or ask your admin to enable access
 *
 * That sentence is not a transient API fault and not a usage limit: the provider
 * reports that this tool's subscription access is inactive. It does not establish
 * that the whole account is blocked. The run reports the provider evidence and
 * the available remedies.
 *
 * This module also recognizes organization-wide holds, which require an appeal.
 * Two detection layers are used, strongest first:
 *
 *   1. Machine-readable codes emitted by the tool (Claude Code's `api_error_code` or `error` on
 *      stream-json `assistant`/`result` events, Codex's auth error codes). These
 *      are exact and locale independent.
 *   2. Verbatim user-facing strings, transcribed from the shipped CLI binaries
 *      (see docs/case-studies/issue-2161/provider-error-strings.md). Used when
 *      only the rendered message survives (most tools give us nothing else).
 *
 * Deliberately NOT matched here:
 *   - "Authentication error · This may be a temporary network issue, please try
 *     again" — Claude Code's own wording says it is transient, so it belongs to
 *     the retry path, not to this terminal path.
 *   - Usage/quota limits ("You've hit your usage limit", "resets 5am") — those
 *     have a reset time and are handled by lib/limits/usage-limit.mjs.
 */

/** Emitted verbatim into the log so /hive, the Telegram monitor and humans can grep for it. */
export const SUBSCRIPTION_BLOCKED_MARKER = '⚠️ SUBSCRIPTION/ACCESS UNAVAILABLE';

export const SUBSCRIPTION_ERROR_KINDS = {
  ORGANIZATION_ON_HOLD: 'organization_on_hold',
  ORG_SUBSCRIPTION_DISABLED: 'org_subscription_disabled',
  API_KEY_AUTH_DISABLED: 'api_key_auth_disabled',
  ADMIN_RESTRICTED: 'admin_restricted',
  ACCOUNT_NO_ACCESS: 'account_no_access',
  LOGIN_REQUIRED: 'login_required',
  BILLING: 'billing',
  PLAN_RESTRICTED: 'plan_restricted',
  API_KEY_INVALID: 'api_key_invalid',
  ACCESS_DENIED: 'access_denied',
};

const K = SUBSCRIPTION_ERROR_KINDS;

/**
 * Machine-readable codes → kind. Sources:
 *   - Claude Code CLI 2.1.233, blocked-state switch (`oauth_org_not_allowed`,
 *     `authentication_failed`, `billing_error`, …).
 *   - Codex CLI 0.147.0 auth error codes (`missing_codex_entitlement`,
 *     `refresh_token_expired`, `disabled_by_admin`, `plan_not_eligible`, …).
 */
export const SUBSCRIPTION_ERROR_CODES = Object.freeze({
  // Claude Code
  organization_on_hold: K.ORGANIZATION_ON_HOLD,
  oauth_org_not_allowed: K.ORG_SUBSCRIPTION_DISABLED,
  authentication_failed: K.LOGIN_REQUIRED,
  token_revoked: K.LOGIN_REQUIRED,
  invalid_api_key: K.API_KEY_INVALID,
  billing_error: K.BILLING,
  credit_balance_low: K.BILLING,
  permission_error: K.ACCESS_DENIED,
  // Codex
  missing_codex_entitlement: K.ACCOUNT_NO_ACCESS,
  disabled_by_admin: K.ADMIN_RESTRICTED,
  plan_not_eligible: K.PLAN_RESTRICTED,
  required_app_unavailable: K.ACCOUNT_NO_ACCESS,
  refresh_token_expired: K.LOGIN_REQUIRED,
  refresh_token_invalidated: K.LOGIN_REQUIRED,
  not_chatgpt_auth: K.LOGIN_REQUIRED,
});

/** Provider ownership prevents one tool from claiming another tool's quoted error. */
const SUBSCRIPTION_ERROR_CODE_TOOLS = Object.freeze({
  organization_on_hold: 'claude',
  oauth_org_not_allowed: 'claude',
  authentication_failed: 'claude',
  token_revoked: 'claude',
  invalid_api_key: 'claude',
  billing_error: 'claude',
  credit_balance_low: 'claude',
  permission_error: 'claude',
  missing_codex_entitlement: 'codex',
  disabled_by_admin: 'codex',
  plan_not_eligible: 'codex',
  required_app_unavailable: 'codex',
  refresh_token_expired: 'codex',
  refresh_token_invalidated: 'codex',
  not_chatgpt_auth: 'codex',
});

/**
 * Substrings that look authentication-ish but are explicitly transient. Checked
 * before every other rule so a network blip is never reported as a cancelled
 * subscription (which would stop the whole hive).
 */
const TRANSIENT_AUTH_PATTERNS = ['this may be a temporary network issue', 'could not authenticate with its upstream provider', 'temporary failure in name resolution'];

/**
 * Issue #4053: an HTML page served by the provider's CDN/WAF instead of an API
 * answer. Claude Code 2.1.x renders every generic 401/403 as
 * "Failed to authenticate. API Error: <status> <html title>" with the code
 * `authentication_failed`, so a Cloudflare challenge
 * ("403 Attention Required! | Cloudflare") looked exactly like an expired login.
 * The page says nothing about the credentials: it is a property of the edge.
 */
const EDGE_BLOCK_PATTERNS = ['attention required! | cloudflare', 'cf-mitigated', 'cloudflare ray id', 'checking your browser before accessing', 'enable javascript and cookies to continue'];
/** Raw HTML or a bare "Just a moment..." title only counts next to an API/HTTP error, never in agent prose. */
const EDGE_BLOCK_WEAK_PATTERNS = ['<!doctype html', '<html', 'just a moment...'];
const API_ERROR_CONTEXT = /\b(?:api error|http)\b:?\s*(?:403|429|5\d\d)\b/;

/**
 * Generic auth/access codes: the CLI uses them for *any* 401/403, including
 * edge pages and short provider incidents. Only these are re-verified by a
 * retry; explicit wordings ("OAuth token revoked", "login expired", …) and
 * every other code stay terminal at once.
 */
const VERIFIABLE_SUBSCRIPTION_CODES = new Set(['authentication_failed', 'permission_error']);
const BILLING_REFUSAL = /(?:^|\bapi error:\s*(?:\d{3}\s+)?)(?:your |the )?subscription (?:has expired|has ended because it was cancelle?d)\b/;

/**
 * Verbatim strings from the shipped CLIs, lower-cased. Provider-specific rules
 * must agree with an explicitly supplied tool. Calls without a tool retain the
 * old rendered-text fallback used by retry classification.
 */
const MESSAGE_RULES = [
  // ---- Claude Code -------------------------------------------------------
  { kind: K.ORGANIZATION_ON_HOLD, tool: 'claude', needles: ['organization has been disabled'] },
  { kind: K.ORGANIZATION_ON_HOLD, tool: 'claude', needles: ['belongs to a disabled organization'] },
  { kind: K.ORG_SUBSCRIPTION_DISABLED, tool: 'claude', needles: ['organization has disabled claude subscription access'] },
  { kind: K.API_KEY_AUTH_DISABLED, tool: 'claude', needles: ['organization has disabled api key authentication'] },
  { kind: K.ACCOUNT_NO_ACCESS, tool: 'claude', needles: ['your account does not have access to claude'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['oauth token revoked'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['login expired'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['not logged in'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['session expired. please run /login'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['oauth session expired and could not be refreshed'] },
  { kind: K.LOGIN_REQUIRED, tool: 'claude', needles: ['anthropic profile login expired'] },
  { kind: K.BILLING, tool: 'claude', needles: ['credit balance is too low'] },
  { kind: K.API_KEY_INVALID, tool: 'claude', needles: ['invalid api key'] },
  { kind: K.API_KEY_INVALID, tool: 'claude', needles: ['invalid auth token'] },
  { kind: K.PLAN_RESTRICTED, tool: 'claude', needles: ['is not available with the claude pro plan'] },
  { kind: K.PLAN_RESTRICTED, tool: 'claude', needles: ['auto mode is unavailable for your plan'] },

  // ---- Codex -------------------------------------------------------------
  { kind: K.ACCOUNT_NO_ACCESS, tool: 'codex', needles: ['you do not have access to codex'] },
  { kind: K.ACCOUNT_NO_ACCESS, tool: 'codex', needles: ['not currently authorized to use codex'] },
  { kind: K.ACCOUNT_NO_ACCESS, tool: 'codex', needles: ['contact your workspace administrator to request access to codex'] },
  { kind: K.LOGIN_REQUIRED, tool: 'codex', needles: ['access token could not be refreshed'] },
  { kind: K.LOGIN_REQUIRED, tool: 'codex', needles: ['oauth refresh token was rejected'] },
  { kind: K.LOGIN_REQUIRED, tool: 'codex', needles: ["not signed in. please run 'codex login'"] },
  // Issue #2397: HTTP 400 invalid_request_error from the Responses API when the
  // ChatGPT plan behind `codex login` does not include the requested model — seen
  // when a ChatGPT Pro subscription lapsed mid-run (openai/codex#17642, #49619).
  { kind: K.PLAN_RESTRICTED, tool: 'codex', needles: ['model is not supported when using codex with a chatgpt account'] },

  // ---- Qwen Code ---------------------------------------------------------
  { kind: K.LOGIN_REQUIRED, tool: 'qwen', needles: ['qwen oauth credentials expired'] },
  { kind: K.LOGIN_REQUIRED, tool: 'qwen', needles: ['refresh token expired or invalid'] },
  { kind: K.LOGIN_REQUIRED, tool: 'qwen', needles: ['failed to obtain valid qwen access token'] },
  { kind: K.PLAN_RESTRICTED, tool: 'qwen', needles: ['coding plan api key not found'] },

  // ---- Gemini CLI --------------------------------------------------------
  { kind: K.LOGIN_REQUIRED, tool: 'gemini', needles: ['please re-authenticate with the correct type'] },
  { kind: K.PLAN_RESTRICTED, tool: 'gemini', needles: ["doesn't have a gemini code assist"] },

  // ---- OpenCode ----------------------------------------------------------
  { kind: K.LOGIN_REQUIRED, tool: 'opencode', needles: ['run `opencode auth login` in the terminal'] },
  { kind: K.LOGIN_REQUIRED, tool: 'opencode', needles: ['oauth token refresh failed and no fallback'] },
  { kind: K.ACCOUNT_NO_ACCESS, tool: 'opencode', needles: ['your account does not have access to ai features'] },

  // ---- Generic provider phrasing (any tool) ------------------------------
  { kind: K.BILLING, test: text => BILLING_REFUSAL.test(text) },
  { kind: K.ORG_SUBSCRIPTION_DISABLED, needles: ['has disabled', 'subscription access'], uncertain: true },
  { kind: K.BILLING, needles: ['subscription has expired'], uncertain: true },
  { kind: K.BILLING, needles: ['subscription has been cancelled'], uncertain: true },
];

const KIND_LABELS = Object.freeze({
  [K.ORGANIZATION_ON_HOLD]: 'Organization disabled — admin appeal required',
  [K.ORG_SUBSCRIPTION_DISABLED]: 'Subscription access is inactive for this organization',
  [K.API_KEY_AUTH_DISABLED]: 'Organization has disabled API key authentication',
  [K.ADMIN_RESTRICTED]: 'Tool access disabled by an administrator',
  [K.ACCOUNT_NO_ACCESS]: 'Account is not authorized to use this tool',
  [K.LOGIN_REQUIRED]: 'Authentication expired — re-login required',
  [K.BILLING]: 'Subscription/billing problem',
  [K.PLAN_RESTRICTED]: 'Current plan does not allow this request',
  [K.API_KEY_INVALID]: 'Invalid API key or auth token',
  [K.ACCESS_DENIED]: 'Provider denied access',
});

const KIND_REASONS = Object.freeze({
  [K.ORGANIZATION_ON_HOLD]: 'Anthropic has disabled this organization. The hold applies to all access under the organization.',
  [K.ORG_SUBSCRIPTION_DISABLED]: "The provider reports that this organization's subscription access to the selected tool is inactive.",
  [K.API_KEY_AUTH_DISABLED]: 'The organization policy rejects API key authentication for this request.',
  [K.ADMIN_RESTRICTED]: 'The provider reports that a workspace administrator disabled access to this tool.',
  [K.ACCOUNT_NO_ACCESS]: 'The provider accepted the credentials but the account has no entitlement for this product. Access must be granted before any further run can succeed.',
  [K.LOGIN_REQUIRED]: 'The stored OAuth credentials are gone, revoked or unrefreshable. Every request will fail until the tool is logged in again.',
  [K.BILLING]: 'The provider reported a billing restriction. Review its message and the billing account to confirm the specific cause.',
  [K.PLAN_RESTRICTED]: 'The account is authenticated, but the requested model/mode is not included in the current plan.',
  [K.API_KEY_INVALID]: 'The configured API key or auth token was rejected by the provider.',
  [K.ACCESS_DENIED]: 'The denial does not identify the cause. An organization access policy, the active credential, or a cancelled or expired subscription are possible causes.',
});

/** Per-tool re-authentication commands, used to build actionable guidance. */
const TOOL_LOGIN_HINTS = Object.freeze({
  claude: 'claude /login  (or set ANTHROPIC_API_KEY for API-key billing)',
  codex: 'codex login  (add --device-auth on a headless machine)',
  qwen: 'qwen  → /auth',
  gemini: 'gemini  → /auth',
  opencode: 'opencode auth login',
  agent: 'agent auth login',
});

const TOOL_ACCOUNT_URLS = Object.freeze({
  claude: 'https://claude.ai/settings/billing',
  codex: 'https://chatgpt.com/codex/settings/usage',
  qwen: 'https://chat.qwen.ai',
  gemini: 'https://codeassist.google.com',
});

const ANTHROPIC_APPEAL_URL = 'https://console.anthropic.com/appeal';
const PROVIDER_REFERENCE = /\bReference(?:\s+ID)?:\s*([a-z0-9][a-z0-9-]*)/i;
const diagnosticValue = value => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.toLowerCase() !== 'unknown' ? text : null;
};

const toText = value => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value?.error?.message === 'string') return value.error.message;
  if (typeof value?.message === 'string') return value.message;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    // Cyclic provider diagnostics can also lack a string conversion. Keep
    // the structured error code available without guessing a text match.
    return '';
  }
};

/**
 * True when the text is an authentication-flavoured error that the provider
 * itself describes as temporary. Such errors must keep using the retry path.
 */
export const isTransientAuthError = value => {
  const lower = toText(value).toLowerCase();
  if (!lower) return false;
  return TRANSIENT_AUTH_PATTERNS.some(p => lower.includes(p));
};

/** True when the text is a CDN/WAF challenge page rather than a provider API error (issue #4053). */
export const isEdgeBlockedResponse = value => {
  const lower = toText(value).toLowerCase();
  if (!lower) return false;
  if (EDGE_BLOCK_PATTERNS.some(p => lower.includes(p))) return true;
  return API_ERROR_CONTEXT.test(lower) && EDGE_BLOCK_WEAK_PATTERNS.some(p => lower.includes(p));
};

const buildGuidance = ({ kind, tool, referenceId, uncertain, lowCredit }) => {
  const loginHint = TOOL_LOGIN_HINTS[tool] || TOOL_LOGIN_HINTS.claude;
  const accountUrl = TOOL_ACCOUNT_URLS[tool] || null;
  if (kind === K.ORGANIZATION_ON_HOLD) {
    return [`Ask an organization admin to appeal at ${ANTHROPIC_APPEAL_URL} and quote ${referenceId ? `provider Reference ID ${referenceId}` : 'the provider’s Reference ID if available'}.`, 'Every run under this organization will fail until Anthropic lifts the hold. Retrying or switching models or tools will not restore access.'];
  }
  if (uncertain && (kind === K.ORG_SUBSCRIPTION_DISABLED || kind === K.BILLING)) {
    return ['Check the provider message and confirm the subscription status and organization access settings with an admin before changing billing or credentials.'];
  }
  if (uncertain && kind === K.LOGIN_REQUIRED) {
    return ['Check the provider status page and verify the active account and authentication method. Re-authenticate if the provider confirms a credential problem.'];
  }
  const steps = [];
  switch (kind) {
    case K.ORG_SUBSCRIPTION_DISABLED:
      steps.push('Check whether the subscription ended after cancellation or a failed renewal; reactivate it if needed.');
      if (accountUrl) steps.push(`Billing page: ${accountUrl}`);
      steps.push('Ask the organization/workspace admin to renew or enable subscription access to this tool.');
      steps.push('Or switch this run to API-key billing instead of the subscription.');
      break;
    case K.API_KEY_AUTH_DISABLED:
      steps.push('Ask the organization admin which authentication method is permitted and configure Claude to use it.');
      break;
    case K.ADMIN_RESTRICTED:
      steps.push('Ask the workspace administrator to review access to this tool.');
      break;
    case K.ACCOUNT_NO_ACCESS:
      steps.push('Request access for this account from the workspace administrator.');
      steps.push('Verify you are logged in with the account that actually owns the subscription.');
      break;
    case K.LOGIN_REQUIRED:
      steps.push(`Re-authenticate the tool: ${loginHint}`);
      break;
    case K.BILLING:
      steps.push(lowCredit ? 'Top up the credit balance for the account used by this run.' : 'Verify the provider’s billing details and restore the affected subscription or credit balance.');
      if (accountUrl) steps.push(`Billing page: ${accountUrl}`);
      break;
    case K.PLAN_RESTRICTED:
      steps.push('Pick a model/mode included in the current plan (see --model), or upgrade the plan.');
      // Issue #2397: a lapsed paid plan shows up as "model not supported", not as billing.
      if (accountUrl) steps.push(`Check that the subscription is still active and renew it if it has lapsed: ${accountUrl}`);
      steps.push(`After a plan change, re-login so the new entitlements are picked up: ${loginHint}`);
      // openai/codex#49396: an active plan gets the same 400 from a stale app-server daemon.
      if (tool === 'codex') steps.push('If the plan is active, update Codex and its app-server daemon, which returns the same error when it is older than the model: `codex app-server daemon update`');
      break;
    case K.API_KEY_INVALID:
      steps.push('Fix or regenerate the configured API key / auth token, then re-run.');
      break;
    case K.ACCESS_DENIED:
      steps.push('Check whether the subscription ended after cancellation or expiry. Renew or reactivate only if billing confirms it.');
      if (accountUrl) steps.push(`Check subscription status at ${accountUrl}`);
      steps.push('Run /status in Claude Code to verify the active account and authentication method; check whether ANTHROPIC_API_KEY overrides the subscription login.');
      steps.push('For an active subscription, ask the organization admin to check access settings, or contact Anthropic support with the request ID.');
      break;
    default:
      steps.push(`Re-authenticate the tool: ${loginHint}`);
  }
  return steps;
};

/**
 * Detect an account/subscription-level block.
 *
 * @param {string|Object} input - Raw message, or a descriptor:
 *   { message, tool, errorCode, apiErrorCode, apiErrorType, apiErrorStatus }
 */
export const detectSubscriptionError = input => {
  const descriptor = typeof input === 'string' || input === null || input === undefined ? { message: input } : input;
  const message = toText(descriptor.message ?? descriptor.error?.message);
  const requestedTool = descriptor.tool ? String(descriptor.tool).toLowerCase() : null;
  const apiErrorCode = diagnosticValue(descriptor.apiErrorCode);
  const legacyCode = diagnosticValue(descriptor.errorCode)?.toLowerCase() ?? null;
  const apiErrorType = diagnosticValue(descriptor.apiErrorType);
  const apiErrorStatus = Number.isFinite(descriptor.apiErrorStatus) ? descriptor.apiErrorStatus : null;
  const lower = message.toLowerCase();
  const matchingRules = MESSAGE_RULES.filter(rule => (rule.test ? rule.test(lower) : rule.needles.every(needle => lower.includes(needle))));
  const rule = matchingRules[0];
  const classificationCode = [apiErrorCode?.toLowerCase(), legacyCode, apiErrorType?.toLowerCase()].find(code => code && Object.hasOwn(SUBSCRIPTION_ERROR_CODES, code));
  const codeTool = classificationCode ? SUBSCRIPTION_ERROR_CODE_TOOLS[classificationCode] : null;
  if (requestedTool && codeTool && requestedTool !== codeTool) return null;
  if (!classificationCode && (!rule || isTransientAuthError(lower) || (requestedTool && rule.tool && requestedTool !== rule.tool))) return null;

  const tool = requestedTool || codeTool || rule?.tool || null;
  const providerRules = matchingRules.filter(match => !match.tool || match.tool === tool);
  const genericAuthCode = VERIFIABLE_SUBSCRIPTION_CODES.has(classificationCode);
  const edgeBlock = Boolean(classificationCode) && isEdgeBlockedResponse(message);
  // Claude's broad 401/403 category can wrap a specific provider diagnosis.
  const explicitDiagnosis = genericAuthCode && !edgeBlock && providerRules.find(match => !match.uncertain);
  const kind = explicitDiagnosis?.kind || (classificationCode ? SUBSCRIPTION_ERROR_CODES[classificationCode] : rule.kind);
  const verifiable = genericAuthCode && !explicitDiagnosis;
  const uncertain = kind === K.ACCESS_DENIED || verifiable || (!classificationCode && rule.uncertain === true);
  const lowCredit = classificationCode === 'credit_balance_low' || lower.includes('credit balance is too low');
  const referenceId = kind === K.ORGANIZATION_ON_HOLD ? (message.match(PROVIDER_REFERENCE)?.[1] ?? null) : null;
  return {
    isSubscriptionError: true,
    kind,
    code: apiErrorCode || legacyCode,
    tool,
    label: uncertain && kind !== K.ACCESS_DENIED ? (kind === K.LOGIN_REQUIRED ? 'Authentication failed — cause unconfirmed' : 'Possible subscription or billing issue') : KIND_LABELS[kind],
    reason: uncertain && kind !== K.ACCESS_DENIED ? 'The provider response suggests an access problem. Its underlying cause is unconfirmed.' : lowCredit && kind === K.BILLING ? 'The provider reports a low credit balance for this request.' : KIND_REASONS[kind],
    message,
    referenceId,
    apiErrorCode,
    apiErrorStatus,
    apiErrorType,
    guidance: buildGuidance({ kind, tool, referenceId, uncertain, lowCredit }),
    verifiable,
    uncertain,
    transientEvidence: edgeBlock ? 'edge_block' : classificationCode && isTransientAuthError(lower) ? 'transient_wording' : null,
  };
};

/** Convenience boolean wrapper mirroring isUsageLimitError(). */
export const isSubscriptionBlockedError = input => detectSubscriptionError(input) !== null;

/**
 * Render the terminal/log block. The first line is SUBSCRIPTION_BLOCKED_MARKER so
 * downstream consumers (/hive worker output scanner, Telegram session monitor,
 * `grep`) have one stable anchor.
 *
 * @returns {string[]} lines
 */
export const formatSubscriptionErrorReport = (info, { tool = null, sessionId = null, tempDir = null, branchName = null, committed = null, preservedTarget = null, resumeCommand = null } = {}) => {
  if (!info) return [];
  const toolName = (info.tool || tool || 'tool').toUpperCase();
  const lines = [];
  lines.push('');
  lines.push(`${SUBSCRIPTION_BLOCKED_MARKER} — ${toolName}: ${info.label}`);
  lines.push(`   Provider said: ${info.message || '(no message)'}`);
  if (info.code) lines.push(`   Error code: ${info.code}${info.apiErrorStatus ? ` (HTTP ${info.apiErrorStatus})` : ''}`);
  else if (info.apiErrorStatus) lines.push(`   HTTP status: ${info.apiErrorStatus}`);
  if (info.apiErrorType) lines.push(`   Error type: ${info.apiErrorType}`);
  // Issue #4053: say how the classification was checked before the run stopped.
  const verification = info.verification || null;
  if (verification?.retries > 0) lines.push(`   Retried: ${verification.retries} time(s)${verification.elapsed ? ` over ${verification.elapsed}` : ''}; access was not restored.`);
  if (verification?.statusSummary) lines.push(`   Status page: ${verification.statusSummary}`);
  lines.push(`   Why this stops the run: ${info.reason}`);
  if (!info.uncertain && !verification?.retries) {
    lines.push('   This is NOT a usage limit and NOT a transient API error. The provider gave no reset time,');
    lines.push('   so retrying, waiting, or switching only the model is not expected to restore access.');
  }
  lines.push('');
  lines.push('   What to do:');
  for (const step of info.guidance || []) lines.push(`     • ${step}`);
  // Issue #4252: failure auto-commits go to the PR branch; recovery/<branch> is only a fallback.
  if (committed === true) lines.push(preservedTarget === 'recovery-branch' ? `   💾 Uncommitted changes were auto-committed to the recovery/${branchName || '<branch>'} branch before stopping (the PR branch was not changed).` : `   💾 Uncommitted changes were auto-committed${branchName ? ` to the PR branch ${branchName}` : ''} before stopping.`);
  else if (committed === false) lines.push('   No recovery commit was recorded.');
  if (tempDir) lines.push(`   📁 Working directory: ${tempDir}`);
  if (branchName) lines.push(`   🌿 Branch: ${branchName}`);
  if (sessionId) lines.push(`   📌 Session ID: ${sessionId}`);
  if (sessionId && resumeCommand) lines.push(`   ▶️  Resume after access is restored: ${resumeCommand}`);
  lines.push('');
  return lines;
};

/**
 * Line logged the moment an access error is detected. A `verifiable` error is
 * re-checked by retries first (issue #4053), so it must not carry
 * SUBSCRIPTION_BLOCKED_MARKER: /hive stops every worker as soon as it sees it.
 */
export const formatSubscriptionDetectionLine = info => {
  if (!info) return '';
  if (info.verifiable) return `⚠️ Unconfirmed access error — ${info.label}${info.code ? ` [${info.code}]` : ''}`;
  return `${SUBSCRIPTION_BLOCKED_MARKER} — ${info.label}`;
};

/** One-line summary used for exit messages, PR comments and commit reasons. */
export const formatSubscriptionErrorSummary = (info, { tool = null } = {}) => {
  if (!info) return '';
  const toolName = (info.tool || tool || 'tool').toUpperCase();
  const diagnostics = [info.code, info.apiErrorType, info.apiErrorStatus && `HTTP ${info.apiErrorStatus}`].filter(Boolean).join(', ');
  return `${toolName} stopped: ${info.label}${diagnostics ? ` [${diagnostics}]` : ''}${info.message ? ` — ${info.message}` : ''}`;
};

/** GitHub failure comments, including the fallback when the log is unavailable. */
export const formatSubscriptionFailureActions = (info, { resumableSessionId = null } = {}) => {
  const steps = (info.guidance || []).map(step => `- ${step}`);
  if (resumableSessionId) steps.push(`- After access is restored, resume session \`${resumableSessionId}\` from the original environment.`);
  return steps.length ? ['### What to do', ...steps].join('\n') : '';
};

export default {
  SUBSCRIPTION_BLOCKED_MARKER,
  SUBSCRIPTION_ERROR_KINDS,
  SUBSCRIPTION_ERROR_CODES,
  detectSubscriptionError,
  isSubscriptionBlockedError,
  isTransientAuthError,
  isEdgeBlockedResponse,
  formatSubscriptionErrorReport,
  formatSubscriptionDetectionLine,
  formatSubscriptionErrorSummary,
};
