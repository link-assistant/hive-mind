/**
 * Resource and API-limit throttling checks for the Telegram solve queue.
 *
 * These are the two decision functions the queue consults before starting a
 * command: `checkSystemResources` (RAM, CPU, disk) and `checkApiLimits`
 * (Claude, Codex and Antigravity quota windows, GitHub API). Both return the same
 * shape — the reasons a command must wait, whether the queue must fall back to
 * one-at-a-time, and whether the command must be rejected outright.
 *
 * Extracted from lib/telegram/solve/queue.mjs (issue #2175) so that file stays
 * under the 1350-line early-warning threshold of the CI file-headroom check
 * (long files cause concurrent PR merge conflicts — issue #1593). They take the
 * queue instance explicitly instead of `this`; SolveQueue keeps thin methods
 * that delegate here, so every caller and test is unaffected.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2175
 */

import { isFormalAiTask } from '../../formal-ai/sidecar.mjs';
import { quotaUsable } from '../../../codex-state/limit-recovery.mjs';
import { getProvider } from '../../git-hosting/index.mjs';
import { hosts, parseCloudUrl } from '../../git-hosting/hosts.mjs';
import { admissionCpu } from '../../queue/task-cpu.mjs';
import { getLimitCache, CACHE_TTL, getCachedAntigravityLimits, getCachedClaudeLimits, getCachedCodexLimits, getCachedGitHubLimits, getCachedMemoryInfo, getCachedCpuInfo, getCachedDiskInfo } from '../../limits/index.mjs';
import { formatWaitingReason } from './queue.helpers.mjs';
import { systemLimits } from '../../config/config.mjs';
import { QUEUE_CONFIG, resolveWeeklyQueueThreshold } from '../../queue/config.mjs';
import { formatLimitResetsAt, formatLocalizedResetTime, lt } from '../../limits/i18n.mjs';

// Some hosts omit numeric quota headers. A missing value is unknown, and
// cannot justify rejecting a task. Cache probes separately for each provider.
async function getHostingUsage(provider, verbose) {
  if (provider === 'github') {
    const result = await getCachedGitHubLimits(verbose);
    if (!result.success) return null;
    return result.githubRateLimit.usedRatio ?? result.githubRateLimit.usedPercentage / 100;
  }
  const key = provider + '-api-usage';
  const cached = getLimitCache().get(key, CACHE_TTL.API);
  if (cached) return cached.ratio;
  let ratio = null;
  try {
    const { remaining, limit } = await getProvider(provider).getRateLimitStatus();
    if (Number(limit) > 0 && remaining != null && Number(remaining) >= 0) ratio = 1 - Number(remaining) / Number(limit);
  } catch {
    if (verbose) console.log(`[VERBOSE] Unable to read ${hosts[provider].displayName} API quota`);
  }
  getLimitCache().set(key, { ratio }, CACHE_TTL.API);
  return ratio;
}

/**
 * Normalize the locale argument, which callers pass either as a bare string or
 * inside an options object.
 * @param {string|{locale?: string}} [options]
 * @returns {string|null}
 */
export function getLocale(options = {}) {
  if (typeof options === 'string') return options;
  return options?.locale || null;
}

/**
 * Suffix a waiting reason with the "waiting for the current command" note.
 * @param {string} reason
 * @param {string|null} locale
 * @returns {string}
 */
export function appendWaitingForCurrentCommand(reason, locale) {
  return `${reason} (${lt('queue_waiting_current_command', {}, { locale })})`;
}

/**
 * Check system resources (RAM, CPU, disk) using cached values
 *
 * Resource threshold modes are now configurable via HIVE_MIND_QUEUE_CONFIG:
 * - 'reject': Immediately reject the command, no queueing
 * - 'enqueue': Block all commands unconditionally until metric drops
 * - 'dequeue-one-at-a-time': Allow one command when above threshold
 *
 * Default strategies:
 * - RAM: enqueue
 * - CPU: enqueue
 * - DISK: enqueue (waits until disk drops below the threshold)
 *
 * See: https://github.com/link-assistant/hive-mind/issues/1155
 * See: https://github.com/link-assistant/hive-mind/issues/1253
 * See: https://github.com/link-assistant/hive-mind/issues/1981
 *
 * @param {number} totalProcessing - Total processing count (queue + external claude processes)
 * @returns {Promise<{ok: boolean, reasons: string[], oneAtATime: boolean, rejected: boolean, rejectReason: string|null}>}
 */
export async function checkSystemResources(queue, totalProcessing = 0, options = {}) {
  const locale = getLocale(options);
  const reasons = [];
  let oneAtATime = false;
  let rejected = false;
  let rejectReason = null;
  // Check RAM (using cached value)
  const memResult = await getCachedMemoryInfo(queue.verbose);
  if (memResult.success) {
    const usedRatio = memResult.memory.usedRatio ?? memResult.memory.usedPercentage / 100;
    if (usedRatio >= QUEUE_CONFIG.thresholds.ram.value) {
      const reason = formatWaitingReason('ram', usedRatio * 100, QUEUE_CONFIG.thresholds.ram.value, { locale }) + (memResult.memory.scope ? ' (' + memResult.memory.scope + ')' : '');
      const strategy = QUEUE_CONFIG.thresholds.ram.strategy;
      queue.recordThrottle(`ram_${strategy}`);
      if (strategy === 'reject') {
        rejected = true;
        rejectReason = reason;
      } else if (strategy === 'dequeue-one-at-a-time') {
        oneAtATime = true;
        if (totalProcessing > 0 || options.pausedCount > 0) {
          reasons.push(appendWaitingForCurrentCommand(reason, locale));
        }
      } else {
        // 'enqueue' - block unconditionally
        reasons.push(reason);
      }
    }
  }
  const cpuResult = await getCachedCpuInfo(queue.verbose);
  if (cpuResult.success) {
    const host = cpuResult.cpuLoad;
    const usageRatio = host.usageRatio >= QUEUE_CONFIG.thresholds.cpu.value ? await admissionCpu(queue, host, options) : host.usageRatio;
    const usagePercent = usageRatio * 100;
    if (usageRatio >= QUEUE_CONFIG.thresholds.cpu.value) {
      const reason = formatWaitingReason('cpu', usagePercent, QUEUE_CONFIG.thresholds.cpu.value, { locale }) + (cpuResult.cpuLoad.scope ? ' (' + cpuResult.cpuLoad.scope + ')' : '');
      const strategy = QUEUE_CONFIG.thresholds.cpu.strategy;
      queue.recordThrottle(`cpu_${strategy}`);
      if (strategy === 'reject') {
        rejected = true;
        rejectReason = reason;
      } else if (strategy === 'dequeue-one-at-a-time') {
        oneAtATime = true;
        if (totalProcessing > 0) {
          reasons.push(appendWaitingForCurrentCommand(reason, locale));
        }
      } else {
        // 'enqueue' - block unconditionally
        reasons.push(reason);
      }
    }
  }
  // Check disk space (using cached value).
  const diskResult = await getCachedDiskInfo(queue.verbose);
  const stores = diskResult.diskSpace?.stores || [diskResult.diskSpace];
  const disk = stores.find(store => store?.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) ?? stores.filter(Boolean).sort((a, b) => b.usedRatio - a.usedRatio)[0];
  if (disk?.availableBytes < systemLimits.minDiskSpaceMb * 2 ** 20) {
    queue.recordThrottle('disk_minimum');
    reasons.push(`Disk (${disk.freeScope || disk.scope}) · ${Math.floor(disk.availableBytes / 2 ** 20)} MiB available, minimum ${systemLimits.minDiskSpaceMb} MiB`);
  } else if (disk) {
    const usedRatio = disk.usedRatio;
    if (usedRatio >= QUEUE_CONFIG.thresholds.disk.value) {
      const reason = formatWaitingReason('disk', usedRatio * 100, QUEUE_CONFIG.thresholds.disk.value, { locale }) + (disk.scope ? ' (' + disk.scope + ')' : '');
      const strategy = QUEUE_CONFIG.thresholds.disk.strategy;
      queue.recordThrottle(`disk_${strategy}`);
      if (strategy === 'reject') {
        rejected = true;
        rejectReason = reason;
      } else if (strategy === 'dequeue-one-at-a-time') {
        oneAtATime = true;
        if (totalProcessing > 0 || options.pausedCount > 0) {
          reasons.push(appendWaitingForCurrentCommand(reason, locale));
        }
      } else {
        // 'enqueue' - block unconditionally
        reasons.push(reason);
      }
    }
  }
  if (options.recovery && (!memResult.success || !cpuResult.success || !diskResult.success)) reasons.push('Waiting for verified resource readings.');
  return { ok: reasons.length === 0 && !rejected, reasons, oneAtATime, rejected, rejectReason };
}

/**
 * Check API limits (Claude, GitHub) using cached values
 *
 * Logic per issue #1133:
 * - CLAUDE_5_HOUR_SESSION_THRESHOLD and CLAUDE_WEEKLY_THRESHOLD use one-at-a-time mode:
 *   when above threshold, allow exactly one command, block if claudeProcessing > 0
 * - GitHub threshold blocks unconditionally when exceeded (ultimate restriction)
 *
 * Logic per issue #1159:
 * - When tool is 'agent', 'gemini', or 'qwen', skip Claude-specific limits entirely since these tools use
 *   different rate limiting backends. Only system resources and GitHub limits apply.
 * - For Claude limits, only count Claude-specific processing items, not agent/codex/gemini/qwen items.
 *   This allows non-Claude tasks to run in parallel even when Claude limits are reached.
 *
 * Logic per issue #1253:
 * - All thresholds now support configurable strategies (reject, enqueue, dequeue-one-at-a-time)
 * - Configuration via HIVE_MIND_QUEUE_CONFIG or individual env vars
 *
 * @param {boolean} hasRunningToolProcess - Whether matching tool work is active
 * @param {number} toolProcessingCount - Count of matching tool items being processed in queue
 * @param {string} tool - The tool being used ('claude', 'agent', 'codex', 'gemini', 'qwen', etc.)
 * @returns {Promise<{ok: boolean, reasons: string[], oneAtATime: boolean, rejected: boolean, rejectReason: string|null}>}
 */
export async function checkApiLimits(queue, hasRunningToolProcess = false, toolProcessingCount = 0, tool = 'claude', options = {}) {
  const locale = getLocale(options);
  const reasons = [];
  let oneAtATime = false;
  let rejected = false;
  let rejectReason = null;
  // Apply Claude-specific limits only when tool is 'claude'
  // Other tools (like 'agent', 'gemini', and 'qwen') use different rate limiting backends and are not
  // affected by Claude API limits (5-hour session, weekly limits)
  // See: https://github.com/link-assistant/hive-mind/issues/1159
  const localModel = isFormalAiTask({ args: options.args });
  const applyClaudeLimits = tool === 'claude' && !localModel;
  const applyCodexLimits = tool === 'codex' && !localModel;
  // Queue callers provide the deduplicated count. Retain positional arguments
  // for other callers that supply independent queue/process observations.
  const totalToolProcessing = options?.totalToolProcessing ?? toolProcessingCount + (hasRunningToolProcess ? 1 : 0);
  // Check Claude limits (using cached value)
  // Only applied when tool is 'claude'
  if (applyClaudeLimits) {
    const claudeResult = await getCachedClaudeLimits(queue.verbose);
    if (claudeResult.success) {
      const sessionPercent = claudeResult.usage.currentSession?.percentage ?? null;
      const weeklyPercent = claudeResult.usage.allModels?.percentage ?? null;
      // Session limit (5-hour)
      // Configurable strategy via HIVE_MIND_QUEUE_CONFIG or HIVE_MIND_CLAUDE_5_HOUR_SESSION_STRATEGY
      // See: https://github.com/link-assistant/hive-mind/issues/1133, #1159, #1253
      if (sessionPercent !== null) {
        const sessionRatio = sessionPercent / 100;
        if (sessionRatio >= QUEUE_CONFIG.thresholds.claude5Hour.value) {
          const reason = formatWaitingReason('claude_5_hour_session', sessionPercent, QUEUE_CONFIG.thresholds.claude5Hour.value, { locale });
          const strategy = QUEUE_CONFIG.thresholds.claude5Hour.strategy;
          queue.recordThrottle(sessionRatio >= 1.0 ? 'claude_5_hour_session_100' : `claude_5_hour_session_${strategy}`);
          if (strategy === 'reject') {
            rejected = true;
            rejectReason = reason;
          } else if (strategy === 'dequeue-one-at-a-time') {
            oneAtATime = true;
            if (totalToolProcessing > 0) {
              reasons.push(appendWaitingForCurrentCommand(reason, locale));
            }
          } else {
            // 'enqueue' - block unconditionally
            reasons.push(reason);
          }
        }
      }
      // Weekly limit
      // Configurable strategy via HIVE_MIND_QUEUE_CONFIG or HIVE_MIND_CLAUDE_WEEKLY_STRATEGY
      // See: https://github.com/link-assistant/hive-mind/issues/1133, #1159, #1253
      if (weeklyPercent !== null) {
        const weeklyRatio = weeklyPercent / 100;
        const { value, strategy } = resolveWeeklyQueueThreshold('claude', claudeResult.subscriptionMonthlyUsd);
        if (weeklyRatio >= value) {
          const reason = formatWaitingReason('claude_weekly', weeklyPercent, value, { locale });
          queue.recordThrottle(weeklyRatio >= 1.0 ? 'claude_weekly_100' : `claude_weekly_${strategy}`);
          if (strategy === 'reject') {
            rejected = true;
            rejectReason = reason;
          } else if (strategy === 'dequeue-one-at-a-time') {
            oneAtATime = true;
            if (totalToolProcessing > 0) {
              reasons.push(appendWaitingForCurrentCommand(reason, locale));
            }
          } else {
            // 'enqueue' - block unconditionally
            reasons.push(reason);
          }
        }
      }
    }
  } else if (applyCodexLimits) {
    const codexResult = await getCachedCodexLimits(queue.verbose);
    if (!codexResult.success || !codexResult.usage) {
      queue.recordThrottle('codex_unverified');
      reasons.push('Codex quota unknown. Retrying verification' + (queue.lastCodexBlocker ? ' · last blocked at ' + queue.lastCodexBlocker : ''));
    } else if (!quotaUsable(codexResult)) {
      reasons.push('Codex access unavailable. Waiting for usable quota.');
      queue.lastCodexBlocker = new Date().toISOString();
    } else {
      const before = reasons.length;
      const sessionPercent = codexResult.usage.currentSession?.percentage ?? null;
      const weeklyPercent = codexResult.usage.allModels?.percentage ?? null;
      if (sessionPercent !== null) {
        const sessionRatio = sessionPercent / 100;
        if (sessionRatio >= QUEUE_CONFIG.thresholds.codex5Hour.value) {
          const reason = formatWaitingReason('codex_5_hour_session', sessionPercent, QUEUE_CONFIG.thresholds.codex5Hour.value, { locale });
          const strategy = QUEUE_CONFIG.thresholds.codex5Hour.strategy;
          queue.recordThrottle(sessionRatio >= 1.0 ? 'codex_5_hour_session_100' : `codex_5_hour_session_${strategy}`);
          if (strategy === 'reject') {
            rejected = true;
            rejectReason = reason;
          } else if (strategy === 'dequeue-one-at-a-time') {
            oneAtATime = true;
            if (totalToolProcessing > 0) {
              reasons.push(appendWaitingForCurrentCommand(reason, locale));
            }
          } else {
            reasons.push(reason);
          }
        }
      }
      if (weeklyPercent !== null) {
        const weeklyRatio = weeklyPercent / 100;
        const { value, strategy } = resolveWeeklyQueueThreshold('codex', codexResult.subscriptionMonthlyUsd);
        if (weeklyRatio >= value) {
          const reason = formatWaitingReason('codex_weekly', weeklyPercent, value, { locale });
          queue.recordThrottle(weeklyRatio >= 1.0 ? 'codex_weekly_100' : `codex_weekly_${strategy}`);
          if (strategy === 'reject') {
            rejected = true;
            rejectReason = reason;
          } else if (strategy === 'dequeue-one-at-a-time') {
            oneAtATime = true;
            if (totalToolProcessing > 0) {
              reasons.push(appendWaitingForCurrentCommand(reason, locale));
            }
          } else {
            reasons.push(reason);
          }
        }
      }
      queue.lastCodexBlocker = reasons.length > before || rejected ? new Date().toISOString() : null;
    }
  } else if (tool === 'antigravity') {
    const antigravity = await (options.getAntigravityLimits ?? getCachedAntigravityLimits)(queue.verbose);
    if (antigravity.success) {
      const { currentSession, allModels } = antigravity.usage;
      const windows = [
        [currentSession, 'antigravity_5_hour_session', QUEUE_CONFIG.thresholds.antigravity5Hour],
        [allModels, 'antigravity_weekly', QUEUE_CONFIG.thresholds.antigravityWeekly],
      ];
      const exhausted = windows.filter(([window]) => window?.percentage === 100);
      for (const [window, metric, { value, strategy }] of exhausted.length ? exhausted : windows) {
        if (!window || (window.percentage < 100 && window.percentage / 100 < value)) continue;
        const reason = formatWaitingReason(metric, window.percentage, value, { locale });
        if (window.percentage === 100) {
          queue.recordThrottle(`${metric}_100`);
          const reset = window.resetsAt && formatLocalizedResetTime(window.resetsAt, { locale });
          reasons.push(reset ? `${reason}. ${formatLimitResetsAt(reset, { locale })}` : reason);
          continue;
        }
        queue.recordThrottle(`${metric}_${strategy}`);
        if (strategy === 'reject') {
          rejected = true;
          rejectReason = reason;
        } else if (strategy === 'dequeue-one-at-a-time') {
          oneAtATime = true;
          if (totalToolProcessing > 0) reasons.push(appendWaitingForCurrentCommand(reason, locale));
        } else {
          reasons.push(reason);
        }
      }
    }
  } else if (queue.verbose) {
    queue.log(`Claude limits not applied for --tool ${tool}`);
  }
  // Check the selected host's limits when the active tool already has a running process.
  // This keeps the queue behavior aligned with the existing one-at-a-time throttling model.
  // Configurable strategy via HIVE_MIND_QUEUE_CONFIG or HIVE_MIND_GITHUB_API_STRATEGY
  if (hasRunningToolProcess) {
    const provider = parseCloudUrl(options.url)?.provider ?? 'github';
    const usedRatio = await (options.getHostingUsage ?? getHostingUsage)(provider, queue.verbose);
    if (Number.isFinite(usedRatio) && usedRatio >= QUEUE_CONFIG.thresholds.githubApi.value) {
      const reason = formatWaitingReason('github', usedRatio * 100, QUEUE_CONFIG.thresholds.githubApi.value, { locale }).replace('GitHub', hosts[provider].displayName);
      const strategy = QUEUE_CONFIG.thresholds.githubApi.strategy;
      queue.recordThrottle(`${provider}_${usedRatio >= 1.0 ? '100' : strategy}`);
      if (strategy === 'reject') {
        rejected = true;
        rejectReason = reason;
      } else if (strategy === 'dequeue-one-at-a-time') {
        oneAtATime = true;
        if (totalToolProcessing > 0) {
          reasons.push(appendWaitingForCurrentCommand(reason, locale));
        }
      } else {
        // 'enqueue' - block unconditionally
        reasons.push(reason);
      }
    }
  }
  return { ok: reasons.length === 0 && !rejected, reasons, oneAtATime, rejected, rejectReason };
}
