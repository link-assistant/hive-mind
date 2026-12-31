import { buildGeolocationEnv, withGeolocationPolicy } from '../../../prompts/geolocation-policy.mjs';
import { promptText } from '../../../prompts/prompt-text.mjs';
import { ensureUseM } from '../../../runtime/modules/use-m-bootstrap.mjs';
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const { $ } = await use('command-stream');
import { log } from '../../../../lib.mjs';
import { sanitizeTerminalText } from '../../../logging/sanitize/credential-sanitization-core.mjs';
import { timeouts, retryLimits, resolveClaudeThinkLevel, getThinkingLevelToTokens, getTokensToThinkingLevel, supportsThinkingBudget, DEFAULT_MAX_THINKING_BUDGET } from '../../../config/config.mjs';
import { createTransientRetryBudget, waitWithCountdown } from '../../tools/runtime/retry.mjs';
import { buildAuthFailureClaim, createAuthFailureRetry } from '../../../auth/auth-failure-retry.mjs'; // Issue #4053
import { buildAuthRemedyLines } from '../../../formal-ai/index.mjs';
import { stringifyErrorValue } from '../../../runtime/errors/error-text.mjs';
import { resolveClaudeModelForExecution } from './model-utils.mjs';
import { assertAdmittedClaudeAuth } from '../canonical-auth.mjs';
import { assertRouterTaskAuthentication } from '../../../router/auth-guard.mjs';
import { createRouterConnectionRunner, isConnectionProbeInterruption } from '../../../router/command-stream.mjs';
import { buildClaudePromptCacheEnv } from '../prompt-cache.mjs';
import { detectSubscriptionError, formatSubscriptionErrorReport, SUBSCRIPTION_ERROR_KINDS } from '../../../limits/subscription-error.mjs';

// Keep error identity separate from its printable message. A provider can
// return a denial inside a nominally successful result on either stream.
const checkForJsonError = text => {
  for (const line of text.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      if (/"(?:error|is_error|type)"\s*:/u.test(line)) return { type: 'incomplete', message: 'Malformed Claude response' };
      continue;
    }
    if (record.type === 'error' || record.is_error === true || record.error || record.terminal_reason === 'api_error' || record.subtype?.startsWith?.('error')) {
      const type = record.error?.type || record.api_error_code || record.type || 'unknown';
      const message = stringifyErrorValue(record.error?.message ?? record.error ?? record.result, { fallback: 'Claude reported an error' });
      return { type: sanitizeTerminalText(String(type)), message: sanitizeTerminalText(message) };
    }
  }
  return null;
};

export const validateClaudeConnection = async (model = 'haiku', { useRouter = false, onOrganizationHold } = {}) => {
  const runConnection = createRouterConnectionRunner({ $, tool: 'claude', useRouter, log, env: () => ({ ...process.env, ...buildClaudePromptCacheEnv(), ...buildGeolocationEnv() }) });
  const checkRouter = () => assertRouterTaskAuthentication({ tool: 'claude', env: { ...process.env, ...(useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) } });
  checkRouter();
  const mappedModel = await resolveClaudeModelForExecution(model, { useRouter });
  // Issue #2130: "run claude login" is wrong advice for a Formal-AI-served model.
  const authRemedyLines = buildAuthRemedyLines({ model, vendorRemedy: 'Please run: claude login' });
  // Issue #2169: a provider outage during validation used to abort the whole run after 3 quick
  // retries (~seconds). Validation now shares the same wall-clock retry budget as execution —
  // 12 h by default, 3-minute minimum wait, all configurable through HIVE_MIND_* env vars.
  const maxRetries = retryLimits.maxTransientErrorRetries;
  let retryCount = 0;
  const transientRetryBudget = createTransientRetryBudget();
  const authFailureRetry = createAuthFailureRetry({ tool: 'claude', budget: transientRetryBudget, log }); // Issue #4053
  const reportOrganizationHold = async output => {
    const message =
      [output.stdout, output.stderr]
        .filter(value => value?.length)
        .join('\n')
        .trim() || (output instanceof Error ? output.message : '');
    const status = message.match(/\bAPI Error:\s*(\d{3})\b/i)?.[1];
    const info = detectSubscriptionError({ tool: 'claude', message, apiErrorStatus: status ? Number(status) : null });
    if (info?.kind !== SUBSCRIPTION_ERROR_KINDS.ORGANIZATION_ON_HOLD) return false;
    for (const line of formatSubscriptionErrorReport(info)) await log(line, { level: 'error' });
    onOrganizationHold?.(info);
    return true;
  };
  // Returns true when a retry was performed (caller should recurse), false when the budget is spent.
  const retryAfterOverload = async context => {
    const retryDecision = transientRetryBudget.evaluate({
      retryCount,
      maxRetries,
      initialDelayMs: retryLimits.initialTransientErrorDelayMs,
      maxDelayMs: retryLimits.maxTransientErrorDelayMs,
      minDelayMs: retryLimits.minTransientErrorDelayMs,
    });
    if (!retryDecision.allowed) {
      await log(`❌ API overload error persisted: ${transientRetryBudget.describeExhaustion(retryDecision)}`, { level: 'error' });
      await log('   The API appears to be heavily loaded. Please try again later.', { level: 'error' });
      return false;
    }
    transientRetryBudget.grant();
    const delayLabel = retryDecision.delayMs >= 60000 ? `${Math.round(retryDecision.delayMs / 60000)} min` : `${Math.round(retryDecision.delayMs / 1000)}s`;
    await log(`⚠️ API overload error ${context}. Retrying in ${delayLabel} (${transientRetryBudget.describeProgress()})...`, { level: 'warning' });
    await waitWithCountdown(retryDecision.delayMs, log);
    retryCount++;
    return true;
  };
  const attemptValidation = async () => {
    await assertAdmittedClaudeAuth();
    try {
      if (retryCount === 0) {
        await log('🔍 Validating Claude CLI connection...');
      } else {
        await log(`🔄 Retry attempt ${retryCount} for Claude CLI validation (${transientRetryBudget.describeProgress()})...`);
      }
      try {
        checkRouter();
        const versionResult = await runConnection`timeout ${Math.floor(timeouts.claudeCli / 6000)} claude --version`;
        if (versionResult.code === 0) {
          const version = versionResult.stdout?.toString().trim();
          detectedClaudeVersion = version; // issue #1146
          if (retryCount === 0) {
            await log(`📦 Claude CLI version: ${version}`);
          }
        }
      } catch (versionError) {
        if (versionError.routerAuthViolation) throw versionError;
        if (retryCount === 0) {
          await log(`⚠️  Claude CLI version check failed (${versionError.code}), proceeding with connection test...`);
        }
      }
      let result;
      try {
        checkRouter();
        result = await runConnection`printf hi | claude --model ${mappedModel} -p --append-system-prompt ${withGeolocationPolicy('')}`;
      } catch (pipeError) {
        if (pipeError.routerAuthViolation || (await isConnectionProbeInterruption(pipeError))) throw pipeError;
        if (await reportOrganizationHold(pipeError)) return false;
        await log(`⚠️  Pipe validation failed (${pipeError.code}), trying timeout approach...`);
        try {
          checkRouter();
          result = await runConnection`timeout ${Math.floor(timeouts.claudeCli / 1000)} claude --model ${mappedModel} -p ${promptText('prompt.templates.connection.greeting', {}, { locale: 'en' })} --append-system-prompt ${withGeolocationPolicy('')}`;
        } catch (timeoutError) {
          if (timeoutError.code === 124) {
            await log(`❌ Claude CLI timed out after ${Math.floor(timeouts.claudeCli / 1000)} seconds`, {
              level: 'error',
            });
            await log('   💡 This may indicate Claude CLI is taking too long to respond', { level: 'error' });
            await log(`   💡 Try running 'claude --model ${mappedModel} -p hi' manually to verify it works`, {
              level: 'error',
            });
            return false;
          }
          throw timeoutError;
        }
      }
      if (await reportOrganizationHold(result)) return false;
      const stdout = result.stdout?.toString() || '';
      const stderr = result.stderr?.toString() || '';
      const jsonError = checkForJsonError(stdout) || checkForJsonError(stderr);
      const isOverloadError = (stdout.includes('API Error: 500') && stdout.includes('Overloaded')) || (stdout.includes('API Error: 529') && stdout.includes('Overloaded')) || (stderr.includes('API Error: 500') && stderr.includes('Overloaded')) || (stderr.includes('API Error: 529') && stderr.includes('Overloaded')) || (jsonError && (jsonError.type === 'api_error' || jsonError.type === 'overloaded_error') && jsonError.message === 'Overloaded');
      if (isOverloadError) {
        if (await retryAfterOverload('during validation')) return await attemptValidation();
        return false;
      }
      const exitCode = result.code ?? result.exitCode; // Bun shell compat
      if (exitCode !== 0 || result.signal || result.killed || result.success === false || result.ok === false) {
        // Issue #4053: a generic 401/403 (e.g. a Cloudflare challenge page during a provider
        // incident) is re-checked before validation fails; explicit wordings stay terminal.
        const failureText = `${stdout}\n${stderr}`.trim();
        if (/failed to authenticate|api error:?\s*40[13]\b/i.test(failureText)) {
          const authRetry = await authFailureRetry.retryOrConfirm(buildAuthFailureClaim({ tool: 'claude', message: failureText.substring(0, 2000), label: 'Claude CLI authentication failed during validation' }), { waitForRetryDelay: waitWithCountdown });
          if (authRetry.retry) return await attemptValidation();
        }
        if (jsonError) {
          await log(`❌ Claude CLI failed: ${jsonError.type} - ${jsonError.message}`, {
            level: 'error',
          });
        } else {
          await log(`❌ Claude CLI failed with exit code ${exitCode}`, { level: 'error' });
          if (stderr) await log(`   Error: ${sanitizeTerminalText(stderr.trim())}`, { level: 'error' });
        }
        if (stderr.includes('Please run /login') || (jsonError && jsonError.type === 'forbidden')) {
          for (const line of authRemedyLines) await log(line, { level: 'error' });
        }
        return false;
      }
      if (jsonError) {
        await log(`❌ Claude CLI returned error: ${jsonError.type} - ${jsonError.message}`, { level: 'error' });
        if (jsonError.type === 'forbidden') {
          for (const line of authRemedyLines) await log(line, { level: 'error' });
        }
        return false;
      }
      if (!stdout.trim()) {
        await log('❌ Claude CLI returned no connection response', { level: 'error' });
        return false;
      }
      await log('✅ Claude CLI connection validated successfully');
      return true;
    } catch (error) {
      if (error.routerAuthViolation) throw error;
      if (await reportOrganizationHold(error)) return false;
      const errorStr = error.message || error.toString();
      if ((errorStr.includes('API Error: 500') && errorStr.includes('Overloaded')) || (errorStr.includes('API Error: 529') && errorStr.includes('Overloaded')) || (errorStr.includes('api_error') && errorStr.includes('Overloaded')) || (errorStr.includes('overloaded_error') && errorStr.includes('Overloaded'))) {
        if (await retryAfterOverload('during validation')) return await attemptValidation();
        return false;
      }
      await log(`❌ Failed to validate Claude CLI connection: ${sanitizeTerminalText(errorStr)}`, { level: 'error' });
      await log('   💡 Make sure Claude CLI is installed and accessible', { level: 'error' });
      return false;
    }
  };
  return await attemptValidation();
};
// Store Claude Code version globally (set during validation)
let detectedClaudeVersion = null;
/** Get the detected Claude Code version @returns {string|null} */
export const getClaudeVersion = () => detectedClaudeVersion;
/** Set the detected Claude Code version (called during validation) @param {string} version */
export const setClaudeVersion = version => {
  detectedClaudeVersion = version;
};
/** Resolve thinking settings based on --think and --thinking-budget options */
export const resolveThinkingSettings = async (argv, log) => {
  const minVersion = argv.thinkingBudgetClaudeMinimumVersion || '2.1.12';
  const version = detectedClaudeVersion || '0.0.0';
  const isNewVersion = supportsThinkingBudget(version, minVersion);
  const maxBudget = argv.maxThinkingBudget ?? DEFAULT_MAX_THINKING_BUDGET;
  const thinkingLevelToTokens = getThinkingLevelToTokens(maxBudget);
  const tokensToThinkingLevel = getTokensToThinkingLevel(maxBudget);
  let thinkingBudget = argv.thinkingBudget;
  let thinkLevel = resolveClaudeThinkLevel(argv.model, argv.think, thinkingBudget, maxBudget);
  let translation = null;
  if (isNewVersion) {
    // Issue #2038: `adaptive` is provider-managed and has no explicit token
    // budget; skip the budget translation and let the model manage thinking.
    if (thinkLevel !== undefined && thinkLevel !== 'adaptive' && thinkingBudget === undefined) {
      thinkingBudget = thinkingLevelToTokens[thinkLevel];
      translation = `--think ${thinkLevel} → --thinking-budget ${thinkingBudget}`;
      if (argv.verbose) {
        await log(`📊 Translating for Claude Code ${version} (>= ${minVersion}):`, { verbose: true });
        await log(`   ${translation}`, { verbose: true });
        if (maxBudget !== DEFAULT_MAX_THINKING_BUDGET) {
          await log(`   Using custom --max-thinking-budget: ${maxBudget}`, { verbose: true });
        }
      }
    }
  } else {
    if (thinkingBudget !== undefined) {
      thinkLevel = tokensToThinkingLevel(thinkingBudget);
      translation = `--thinking-budget ${thinkingBudget} → --think ${thinkLevel}`;
      if (argv.verbose) {
        await log(`📊 Translating for Claude Code ${version} (< ${minVersion}):`, { verbose: true });
        await log(`   ${translation}`, { verbose: true });
      }
      thinkingBudget = undefined;
    }
  }
  return { thinkingBudget, thinkLevel, translation, isNewVersion, maxBudget };
};
/** Check if Playwright MCP is available and connected to Claude @returns {Promise<boolean>} */
