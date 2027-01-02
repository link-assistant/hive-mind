// Issue #4258: Telegram surface for CI stops that need a person.
//
// reportAutomationStop() prints one `🛑 Automation stopped [reason]: title` line
// into the session log for every stop. The session monitor captures that log,
// so a stop that no amount of waiting or restarting can resolve (GitHub Actions
// disabled, workflow runs waiting for approval, runs that never started) is
// replayed into the Telegram completion message, next to the pull request
// comment that reportAutomationStop posts.

import { classifyTaskFailure, emptyRepositoryStop } from '../cli/tasks/failure-signature.mjs';
import { prerequisiteStop, prerequisiteRecords, stopCode, describeStopOutcome, mergeEvidence } from '../sessions/stop-outcome.mjs';
import { CLOSED_ISSUE_HOLD_STATUS } from '../github/solve/closed-issue.mjs';
import { parseSolveProgressEvent } from '../cli/solve/progress.mjs';
import { readLogTextBounded } from '../logging/bounded-read.mjs';
import { AUTOMATION_STOP_LOG_PREFIX, AUTOMATION_STOP_LOG_MESSAGE_PREFIX, describeStopReason } from '../automation/automation-stop-reporting.mjs';

/** Stop reasons that mean "manual action required" for CI; only these reach Telegram. */
export const CI_TELEGRAM_STOP_REASONS = Object.freeze(['actions_disabled', 'ci_approval_required', 'ci_not_started', 'ci_runner_capacity']);

const MAX_MESSAGE_LENGTH = 400;
const MAX_STEPS = 3;

const truncate = (value, limit = MAX_MESSAGE_LENGTH) => {
  const text = String(value || '').trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
};

/**
 * Find the last CI stop reported in a captured session log.
 * @param {string} logText
 * @returns {{reason: string, title: string, message: string|null}|null}
 */
export function parseCiStopFromLog(logText) {
  if (!logText) return null;
  const lines = String(logText).split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const start = line.indexOf(AUTOMATION_STOP_LOG_PREFIX);
    if (start === -1) continue;
    const rest = line.slice(start + AUTOMATION_STOP_LOG_PREFIX.length);
    const close = rest.indexOf(']: ');
    if (close === -1) continue;
    const reason = rest.slice(0, close).trim();
    // The last stop decides how the run ended; an earlier CI stop that was
    // followed by a different stop is not the reason this session ended.
    if (!CI_TELEGRAM_STOP_REASONS.includes(reason)) return null;
    const next = lines[index + 1] || '';
    const messageAt = next.indexOf(AUTOMATION_STOP_LOG_MESSAGE_PREFIX);
    const message = messageAt === -1 ? null : next.slice(messageAt + AUTOMATION_STOP_LOG_MESSAGE_PREFIX.length).trim() || null;
    return { reason, title: rest.slice(close + 3).trim(), message };
  }
  return null;
}

/**
 * Format a parsed CI stop for the Telegram completion message.
 * @param {{reason: string, title: string, message: string|null}|null} parsed
 * @returns {string}
 */
export function formatCiStopSection(parsed) {
  if (!parsed) return '';
  const description = describeStopReason(parsed.reason);
  const body = [`Manual action required: ${parsed.title || description.title}.`];
  if (parsed.message) body.push(truncate(parsed.message));
  body.push(truncate(description.detail));
  body.push('');
  body.push('Next steps:');
  for (const step of description.nextSteps.slice(0, MAX_STEPS)) body.push(`  • ${step}`);
  return `🛑 CI blocked — the automation stopped\n\`\`\`\n${body.join('\n')}\n\`\`\``;
}

/**
 * Build the Telegram completion section for a CI stop found in the session log.
 * @param {string} logText
 * @returns {string}
 */
export const buildCiStopSectionFromLog = logText => formatCiStopSection(parseCiStopFromLog(logText));

/**
 * Read the session log (bounded head+tail: the stop is printed as the run ends)
 * and build the CI stop section. Never throws; returns '' when nothing applies.
 * @param {string|null} logPath
 * @param {{readFile?: Function, verbose?: boolean}} [options]
 * @returns {Promise<string>}
 */
export async function buildCiStopExtraSection(logPath, { minByteOffset = 0, readFile = null, verbose = false, onStop, exitCode, decision, pullRequestState } = {}) {
  const held = exitCode === 1 && decision?.decision === 'stopped' && prerequisiteStop(decision.reason);
  if (!logPath && !held) return '';
  try {
    const logText = logPath ? await readLogTextBounded(logPath, { readFile, minByteOffset, verbose }) : '';
    if (!held && exitCode === 1 && classifyTaskFailure({ exitCode }, logText) === 'repository-empty') {
      const outcome = emptyRepositoryStop(logText);
      onStop?.(outcome);
      return describeStopOutcome(outcome);
    }
    const sections = [buildCiStopSectionFromLog(logText)];
    const event = parseSolveProgressEvent(logText);
    const reason = held ? decision.reason : event?.phase === 'finished' && event.decision === 'incomplete' && /^[a-z0-9_]{1,80}$/.test(event.mergeStop || '') ? event.mergeStop : stopCode(logText);
    if (reason) {
      const outcome = { reason, ...mergeEvidence(pullRequestState) };
      if (prerequisiteStop(reason)) {
        Object.assign(outcome, { evidence: prerequisiteRecords(logText), inconclusive: !!event?.verificationInconclusive, ...(held && { checkedHeadSha: decision.checkedHeadSha }) });
        onStop?.(outcome);
        return [describeStopOutcome(outcome), event?.noticeFailed && 'The GitHub notice remains unconfirmed.'].filter(Boolean).join(' ');
      }
      onStop?.(outcome);
      if (outcome.mergedAt) return describeStopOutcome(outcome);
      if (!sections[0] && !event?.mergeStop) sections.push(describeStopOutcome(outcome));
    }
    if (event?.phase === 'finished' && event.decision === 'held' && event.reason === 'issue_closed') sections.push(`ℹ️ ${CLOSED_ISSUE_HOLD_STATUS}`);
    if (event?.phase === 'finished' && event.decision === 'incomplete') {
      // Only replay machine reason codes. Raw GitHub stderr stays in the solve log.
      if (typeof event.mergeStop === 'string' && /^[a-z0-9_]{1,80}$/.test(event.mergeStop)) sections.push(`⚠️ Auto-merge stopped (${event.mergeStop.replaceAll('_', ' ')})`);
      if (event.noticeFailed) sections.push('⚠️ The blocker comment could not be confirmed on GitHub.');
      if (event.verificationInconclusive) sections.push('⚠️ Result verification was inconclusive.');
    }
    return sections.filter(Boolean).join('\n');
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] Could not build CI stop section for ${logPath}: ${error?.message || error}`);
    return '';
  }
}

export default { CI_TELEGRAM_STOP_REASONS, parseCiStopFromLog, formatCiStopSection, buildCiStopSectionFromLog, buildCiStopExtraSection };
