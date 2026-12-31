#!/usr/bin/env node
import { observeLaunch, launchSession, unconfirmedLaunch } from '../launch-receipt.mjs';
import { parseScreenExitMarkerPath } from '../../cli/start-screen-exit-marker.mjs';
import { updateProgress } from '../progress.mjs';
import { taskOperation } from '../../sessions/task-operation.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
/* eslint-disable no-await-in-loop -- the consumer polls on an interval and edits queue messages one at a time under the Telegram rate limit */
/**
 * Telegram Solve Queue Library
 *
 * Producer/consumer queue for /solve commands in the Telegram bot. Implements
 * resource-aware throttling (RAM, CPU, disk), API limit checking (Claude,
 * GitHub), a minimum interval between command starts, running-process
 * detection, and status tracking (Queued -> Waiting -> Starting -> Started).
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1041
 */
import { observeWork, boundedProbe } from '../../runtime/probe-deadline.mjs';
import { getLimitCache } from '../../limits/index.mjs';
export { formatDuration, getRunningAgentProcesses, getRunningClaudeProcesses, getRunningCodexProcesses, getRunningGeminiProcesses, getRunningProcesses, getRunningQwenProcesses } from './queue.helpers.mjs';
import { linkedIssue, hostingQueues, collectExecutingItems, formatDuration, formatQueueToolSection, formatWaitingReason, getRunningAgentProcesses, getRunningClaudeProcesses, getRunningCodexProcesses, getRunningGeminiProcesses, getRunningProcesses, getRunningQwenProcesses, getRunningSessionItems, groupQueueItemsByTool, hydrateFailedQueueItems, normalizeQueueUrl, partitionQueueHistory, reportDequeueDecision } from './queue.helpers.mjs';
import { readLaunchFailedEvents } from '../../sessions/store.mjs';
export { QUEUE_CONFIG, THRESHOLD_STRATEGIES } from '../../queue/config.mjs';
import { QUEUE_CONFIG } from '../../queue/config.mjs';
import { launchRetryReason, recordPreparation } from '../../queue/launch-retry.mjs';
import { escapeMarkdown } from '../messages/telegram-markdown.mjs';
import { reserveStartSlotForQueue } from '../../queue/start-reservation.mjs';
import { getQueueWorkSnapshot, readToolProcessSnapshot } from '../../queue/work.mjs';
import { formatLaunchedFixMessage } from '../../cli/fix/progress.mjs';
import { classifySessionOutcome, formatExecutingWorkSessionMessage, formatFailedLaunchMessage, formatStartingWorkSessionMessage } from '../../logging/work-session-formatting.mjs';
import { canonicalizeGitHubUrl as canonicalizeQueueUrl } from '../../github/urls/url-parser.mjs';
import { t } from '../../i18n/i18n.mjs';
import { queueEdit, renderItemMessage } from './queue-edits.mjs';
import { TELEGRAM_PRIORITY_LOW, withTelegramRequestPriority } from '../rate-limit.mjs';
import { lt } from '../../limits/i18n.mjs';
import { SolveDependencyTracker } from './dependencies.mjs';
import { installSolveQueueDependencyMethods } from './queue.dependencies.mjs';
// Issue #2175: throttling decisions live in their own module to keep this file under the 1350-line warning threshold.
import { checkApiLimits as checkApiLimitsImpl, checkSystemResources as checkSystemResourcesImpl, getLocale } from './queue.throttling.mjs';
import { QueueItemStatus, SolveQueueItem, reconcileUnconfirmedLaunch } from './queue.item.mjs';
export { QueueItemStatus };
// Issue #4069: loaded on the first waiting task; `isSessionActive` must be synchronous.
let sessionMonitorModule = null;
function loadSessionMonitorModule() {
  return import('../../sessions/monitor/index.mjs').then(module => (sessionMonitorModule = module)).catch(error => console.error(`[solve_queue] Could not load the session monitor: ${error?.message || error}`));
}
function appendRemainingDuration(reason, ms, locale) {
  return `${reason} (${lt('remaining', { duration: formatDuration(ms, { locale }) }, { locale })})`;
}

/**
 * A waiting reason with its numbers and durations blanked, so "CPU usage is 91%" and
 * "CPU usage is 87%" are the same news while "CPU usage" and "Disk usage" are not (issue #2571).
 * @param {string|null} reason
 * @returns {string|null}
 */
export function waitingReasonSkeleton(reason) {
  if (typeof reason !== 'string') return null;
  return reason.replace(/(?:\d+(?:\.\d+)?\s?[dhms]\b\s*)+/g, '# ').replace(/\d+(?:\.\d+)?/g, '#');
}

function buildQueueItemTelegramOptions(item, verbose) {
  const options = { verbose };
  if (item.ctx?.message?.business_connection_id) options.business_connection_id = item.ctx.message.business_connection_id;
  const messageThreadId = item.messageInfo?.messageThreadId ?? item.ctx?.message?.message_thread_id ?? null;
  if (messageThreadId !== null) options.message_thread_id = messageThreadId;
  return options;
}
/**
 * Solve Queue - Producer/Consumer queue for /solve commands
 *
 * Uses separate queues for each tool type to ensure:
 * - Claude tasks never block agent, codex, gemini, or qwen tasks (and vice versa)
 * - Each tool queue maintains FIFO order
 * - Each tool has independent rate limiting
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1159
 */
export class SolveQueue {
  constructor(options = {}) {
    this.dockerInventory = options.dockerInventory;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 30000;
    this.verbose = options.verbose || false;
    this.executeCallback = options.executeCallback || null;
    this.messageUpdateCallback = options.messageUpdateCallback || null;
    this.getRunningProcessesFn = options.getRunningProcesses || getRunningProcesses;
    this.getToolProcessSnapshotFn = options.getToolProcessSnapshot || (options.getRunningProcesses ? null : readToolProcessSnapshot);
    this.getRunningIsolatedSessionsFn = options.getRunningIsolatedSessions || null;
    // Source of currently-executing detached sessions (with issue/PR URLs) used to list executing tasks in the detailed status (issue #1837).
    this.getRunningSessionItemsFn = options.getRunningSessionItems || getRunningSessionItems;
    this.autoStart = options.autoStart !== false;
    this.wakeOnEnqueue = options.wakeOnEnqueue;
    // Issue #4143: while the instance drains, the consumer starts nothing; queued items stay for the next instance.
    this.isIntakePausedFn = options.isIntakePaused || null;
    // Separate queues per tool type - claude tasks never block other tool tasks See: https://github.com/link-assistant/hive-mind/issues/1159
    this.queues = {
      claude: [],
      agent: [],
      codex: [],
      qwen: [],
      gemini: [],
      antigravity: [],
      opencode: [],
    };
    this.processing = new Map();
    this.startReservations = new Map();
    this.completed = [];
    this.failed = [];
    this.isRunning = true;
    // Timing - separate per tool to ensure independent processing
    this.lastStartTimeByTool = {
      claude: null,
      agent: null,
      codex: null,
      qwen: null,
      gemini: null,
      antigravity: null,
    };
    this.lastStartTime = null; // Legacy: global last-start timestamp
    // Consumer task reference
    this.consumerTask = null;
    // Statistics
    this.stats = {
      totalEnqueued: 0,
      totalStarted: 0,
      totalCompleted: 0,
      totalFailed: 0,
      totalCancelled: 0,
      throttleReasons: {},
    };
    // Issue #4069: items that start only after other tasks (`/after`, `/enqueue`, blockers) wait here, outside the tool queues.
    this.isSessionActiveFn = options.isSessionActive || null;
    this.dependencies = new SolveDependencyTracker({ isSessionActive: names => this.isSessionActive(names), onRelease: (entry, summary) => this.releaseWaitingItem(entry, summary), onFail: (entry, reason) => this.failWaitingItem(entry, reason), log: message => this.log(message) });
    this.log('SolveQueue initialized with separate tool queues');
  }
  /** Whether a tracked session matches any of `names` (issue #4069). Reads the session monitor unless one was injected. */
  isSessionActive(names) {
    if (this.isSessionActiveFn) return this.isSessionActiveFn(names);
    return Boolean(sessionMonitorModule?.findTrackedSessionByIdentifier?.([...names]));
  }
  /**
   * Add a task that starts only after other tasks (issue #4069). The item waits
   * outside the tool queues and joins its tool queue once every awaited task has
   * finished (`finish` mode) or succeeded (`success` mode).
   * @param {Object} options - Queue item options, as for `enqueue`
   * @param {{targets: object[], mode: string}} dependency
   * @returns {SolveQueueItem}
   */
  enqueueAfter(options, { targets, mode }) {
    const item = new SolveQueueItem(options);
    item.ctx?.intake?.queue(item.id);
    item.setWaiting(options.waitingReason || null);
    item.dependencyMode = mode;
    this.dependencies.add(item, { targets, mode });
    this.log(`Waiting for dependencies: ${item.toString()} to ${item.tool} queue`);
    this.stats.totalEnqueued++;
    this.stats.totalWaitedForTasks = (this.stats.totalWaitedForTasks || 0) + 1;
    this.dependencies.start();
    if (!this.isSessionActiveFn && !sessionMonitorModule) loadSessionMonitorModule();
    return item;
  }
  /**
   * Get the queue array for a specific tool, creating it if needed
   * @param {string} tool - Tool type ('claude', 'agent', 'codex', 'gemini', etc.)
   * @returns {Array} The queue array for this tool
   */
  getToolQueue(tool) {
    if (!this.queues[tool]) {
      this.queues[tool] = [];
    }
    return this.queues[tool];
  }
  /**
   * Get combined queue length across all tools (for backwards compatibility)
   * @returns {number} Total queue length
   */
  get queue() {
    let total = [];
    for (const toolQueue of Object.values(this.queues)) {
      total = total.concat(toolQueue);
    }
    return total;
  }
  /**
   * Get total pending count across all tool queues
   * @returns {number} Total pending items
   */
  getTotalQueueLength() {
    let total = 0;
    for (const toolQueue of Object.values(this.queues)) {
      total += toolQueue.length;
    }
    return total;
  }
  /**
   * Log message if verbose mode is enabled
   * @param {string} message
   */
  log(message) {
    if (this.verbose) {
      console.log(`[VERBOSE] /queue: ${message}`);
    }
  }
  /**
   * Add a solve command to the appropriate tool queue
   * Items are added to the queue for their specific tool type.
   * @param {Object} options - Queue item options
   * @returns {SolveQueueItem} The queued item
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  enqueue(options) {
    const item = new SolveQueueItem(options);
    item.ctx?.intake?.queue(item.id);
    const toolQueue = this.getToolQueue(item.tool);
    toolQueue.push(item);
    this.stats.totalEnqueued++;
    this.audit?.('queue_added', item);
    this.log(`Enqueued: ${item.toString()} to ${item.tool} queue, queue length: ${toolQueue.length}`);
    // Start consumer if not already running
    if (this.autoStart) this.ensureConsumerRunning();
    if (this.wakeOnEnqueue) this.wake?.();
    return item;
  }
  /**
   * Find an item by URL in any queue or processing items
   * Used to prevent duplicate URLs from being added to the queue
   * @param {string} url - The URL to search for
   * @returns {SolveQueueItem|null} The found item or null
   * @see https://github.com/link-assistant/hive-mind/issues/1080
   */
  findByUrl(url, operation) {
    if (operation) return this.findLaunchConflict(url, [], operation);
    // Issue #2166: `/solve` and `/stop` must agree on what "the same task" means.
    // Comparing raw strings made `…/pull/18` and `…/pull/18#issuecomment-123`
    // two different tasks, so a chat owner could not stop a task they had just
    // started from a copied comment link. Both sides collapse to the canonical
    // URL (no query string, no fragment) before comparing.
    const target = canonicalizeQueueUrl(url);
    const matches = item => canonicalizeQueueUrl(item.url) === target;
    // Check all tool queues
    for (const toolQueue of Object.values(this.queues)) {
      const queuedItem = toolQueue.find(matches);
      if (queuedItem) {
        return queuedItem;
      }
    }
    // Check processing items
    for (const item of this.processing.values()) {
      if (matches(item)) {
        return item;
      }
    }
    // Issue #4069: items that wait for other tasks are queued too.
    return this.dependencies.findByUrl(url, canonicalizeQueueUrl);
  }
  /**
   * Cancel a queued item by ID
   * Searches all tool queues to find the item.
   * @param {string} id - Item ID
   * @returns {boolean} True if cancelled
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  cancel(id) {
    // Search all tool queues
    for (const [tool, toolQueue] of Object.entries(this.queues)) {
      const queueIndex = toolQueue.findIndex(item => item.id === id);
      if (queueIndex !== -1) {
        const item = toolQueue.splice(queueIndex, 1)[0];
        item.setCancelled();
        this.stats.totalCancelled++;
        this.log(`Cancelled queued item: ${item.toString()} from ${tool} queue`);
        this.rememberCancelled(item);
        return true;
      }
    }
    // Issue #4069: an item waiting for other tasks; whatever waits for it moves on.
    const entry = this.dependencies.remove(id);
    if (entry) {
      entry.item.setCancelled();
      this.stats.totalCancelled++;
      this.log(`Cancelled waiting item: ${entry.item.toString()}`);
      this.rememberCancelled(entry.item);
      return true;
    }
    const starting = this.processing.get(id);
    if (starting?.status === QueueItemStatus.STARTING && (!starting.dispatchStarted || starting.identifying)) {
      starting.setCancelled();
      this.processing.delete(id);
      this.stats.totalCancelled++;
      this.rememberCancelled(starting);
      return true;
    }
    if (this.processing.has(id)) {
      this.log(`Cannot cancel processing item: ${id}`);
      return false;
    }
    return false;
  }
  /**
   * Get queue statistics
   * @returns {Object}
   */
  getStats() {
    // Calculate per-tool queue stats
    const queuedByTool = {};
    let totalQueued = 0;
    for (const [tool, toolQueue] of Object.entries(this.queues)) {
      queuedByTool[tool] = toolQueue.length;
      totalQueued += toolQueue.length;
    }
    return {
      queued: totalQueued,
      queuedByTool,
      waitingForTasks: this.dependencies.size,
      processing: this.processing.size,
      completed: this.completed.length,
      failed: this.failed.length,
      ...this.stats,
      cacheStats: getLimitCache().getStats(),
      lastStartTime: this.lastStartTime,
      lastStartTimeByTool: this.lastStartTimeByTool,
      isRunning: this.isRunning,
    };
  }
  /**
   * Count processing items by tool type
   * Used for tool-specific limit checking - e.g., Claude limits only count Claude processing items
   * @param {string} tool - Tool type to count ('claude', 'agent', 'codex', 'gemini', etc.)
   * @returns {number} Count of processing items with the specified tool
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  getProcessingCountByTool(tool) {
    let count = 0;
    for (const item of this.processing.values()) {
      if (item.tool === tool) {
        count++;
      }
    }
    return count;
  }
  recordStart(tool = 'claude', startTime = Date.now()) {
    this.lastStartTimeByTool[tool] = startTime;
    this.lastStartTime = startTime;
    return startTime;
  }
  reserveStartSlot(options = {}) {
    return reserveStartSlotForQueue(this, options);
  }
  /**
   * Find the next startable item across all tool queues. Each tool is checked
   * independently so tool-specific limits do not block unrelated tools; issue
   * #2015 adds a global startup interval, so even when multiple tools are
   * startable this returns only the oldest startable item (global FIFO) to
   * prevent burst launches. Queued items are rejected immediately when a
   * 'reject' strategy threshold is exceeded rather than left waiting.
   *
   * @returns {Promise<Array<{item: SolveQueueItem, tool: string, index: number, check: Object}>>}
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   * @see https://github.com/link-assistant/hive-mind/issues/1555
   */
  async findStartableItems() {
    const startableItems = [];
    // Record the decision for each tool and hosting provider (#2051).
    const headDiagnostics = [];
    for (const [tool, toolQueue, delayed] of hostingQueues(this.queues)) {
      if (delayed) continue;
      // Check each host's oldest item for this tool.
      const check = await this.canStartCommand({ tool, args: toolQueue[0].args, url: toolQueue[0].url, locale: toolQueue[0].locale || null });
      // Reject items that share these thresholds immediately (#1555).
      if (check.rejected) {
        await this.rejectAllItemsInQueue(tool, toolQueue, check.rejectReason);
        continue;
      }
      const item = toolQueue[0];
      if (!item) continue;
      // Determine startability and capture the blocking reason(s) for diagnostics. For tool-specific one-at-a-time, only count that tool's processing items.
      const toolProcessingCount = check.toolProcessingCount ?? this.getProcessingCountByTool(tool);
      let startable = false;
      const blockReasons = Array.isArray(check.reasons) ? [...check.reasons] : [];
      if (check.canStart) {
        if (check.oneAtATime && toolProcessingCount > 0) {
          // One-at-a-time for this tool with a task already processing: skip it but don't block other tools.
          blockReasons.push(`one-at-a-time: ${toolProcessingCount} ${tool} task(s) already processing`);
        } else {
          startable = true;
          startableItems.push({ item, tool, index: this.getToolQueue(tool).indexOf(item), check });
        }
      }
      headDiagnostics.push({ tool, item, ageMs: Date.now() - item.createdAt, startable, blockReasons });
    }
    // Global FIFO: the oldest startable head wins the (globally paced) startup slot.
    startableItems.sort((a, b) => a.item.createdAt - b.item.createdAt);
    const selected = startableItems.slice(0, 1);
    // Observe the dequeue decision (issue #2051): see reportDequeueDecision().
    reportDequeueDecision(this, headDiagnostics, selected[0]);
    return selected;
  }
  /**
   * Reject all items in a tool queue and notify users.
   * Called when a 'reject' strategy threshold is exceeded for queued items.
   *
   * @param {string} tool - Tool type (e.g., 'claude', 'agent', 'codex', 'gemini')
   * @param {SolveQueueItem[]} toolQueue - The tool's queue array
   * @param {string} rejectReason - Reason for rejection
   * @see https://github.com/link-assistant/hive-mind/issues/1555
   */
  async rejectAllItemsInQueue(tool, toolQueue, rejectReason) {
    while (toolQueue.length > 0) {
      const item = toolQueue.shift();
      const pending = this.getToolQueue(tool);
      if (toolQueue !== pending) {
        const index = pending.indexOf(item);
        if (index < 0) continue;
        pending.splice(index, 1);
      }
      const reason = rejectReason || lt('resource_limit_exceeded', {}, { locale: item.locale });
      item.setFailed(reason);
      this.failed.push(item);
      this.stats.totalFailed++;
      this.log(`Rejected queued item: ${item.toString()} from ${tool} queue - ${reason}`);
      await this.updateItemMessage(item, t('telegram.solve_rejected', { infoBlock: item.infoBlock, reason }, { locale: item.locale }));
    }
    while (this.failed.length > 100) this.failed.shift();
    await this.reconcileDependencies();
  }
  /**
   * Find first queue item that can start based on its tool's limits (legacy compatibility)
   * With separate queues, returns the first startable item from any tool queue.
   * @returns {Promise<{item: SolveQueueItem|null, index: number, check: Object}>}
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  async findStartableItem() {
    const startableItems = await this.findStartableItems();
    if (startableItems.length > 0) {
      // Return the first startable item (arbitrary order among tools)
      const first = startableItems[0];
      return { item: first.item, index: first.index, check: first.check };
    }
    return { item: null, index: -1, check: null };
  }
  /**
   * Get queue items summary for display
   * Combines items from all tool queues into a single pending list.
   * @returns {Object}
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  getQueueSummary() {
    // Collect pending items from all tool queues
    const pending = [];
    for (const [tool, toolQueue] of Object.entries(this.queues)) {
      for (const item of toolQueue) {
        pending.push({
          id: item.id,
          url: item.url,
          ...linkedIssue(item),
          requester: item.requester,
          waitTime: item.getWaitTime(),
          createdAt: item.createdAt,
          status: item.status,
          waitingReason: item.waitingReason,
          tool,
        });
      }
    }
    // Issue #4069: items that wait for other tasks are pending too.
    for (const item of this.dependencies.list()) {
      pending.push({ id: item.id, url: item.url, ...linkedIssue(item), requester: item.requester, waitTime: item.getWaitTime(), createdAt: item.createdAt, status: item.status, waitingReason: item.waitingReason, tool: item.tool, waitingForTasks: true });
    }
    // Sort by createdAt to show oldest first (global order)
    pending.sort((a, b) => a.createdAt - b.createdAt);
    return {
      pending,
      processing: Array.from(this.processing.values()).map(item => ({
        id: item.id,
        url: item.url,
        ...linkedIssue(item),
        requester: item.requester,
        startedAt: item.startedAt,
        status: item.status,
        tool: item.tool,
      })),
    };
  }
  /**
   * Count distinct work across local CLI trees, live tracked executions and
   * in-flight queue items. Idle vendor services do not represent work.
   *
   * @param {string[]} tools - Tool queues to count
   * @returns {Promise<{byTool: Object, processByTool: Object, isolatedByTool: Object, total: number, isolatedTotal: number, processTotal: number}>}
   */
  async getExternalProcessingSnapshot(tools = Object.keys(this.queues)) {
    return getQueueWorkSnapshot(this, [...new Set(tools)]);
  }
  /**
   * Check if a new command can start.
   *
   * - #1061: a running Claude process is a metric, not a limit by itself;
   *   commands run in parallel while actual limits are not exceeded.
   * - #1159: tools have independent limits — Claude limits (and Claude
   *   processing counts) apply only to the 'claude' tool, so non-Claude tasks
   *   run in parallel when Claude limits are reached.
   * - #1253: every threshold supports a configurable strategy — 'reject'
   *   (reject without queueing), 'enqueue' (block until the metric drops), or
   *   'dequeue-one-at-a-time' (allow one, block subsequent).
   *
   * @param {Object} options - Options for the check
   * @param {string} options.tool - The tool being used ('claude', 'agent', 'codex', 'gemini', 'qwen', etc.)
   * @returns {Promise<{canStart: boolean, rejected?: boolean, rejectReason?: string, reason?: string, reasons?: string[], oneAtATime?: boolean}>}
   */
  async canStartCommand(options = {}) {
    // Only race observations. Slot reservation and dispatch happen after
    // this await, so a late result has no authority to launch a task.
    try {
      const signal = AbortSignal.timeout(this.probeTimeoutMs);
      return await boundedProbe('admission', () => this.readAdmission(options, signal), signal);
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      const reason = 'Admission checks timed out. Retrying.';
      return { canStart: false, reason, reasons: [reason] };
    }
  }
  async readAdmission(options, signal) {
    const blocked = await (await import('../../../pressure/state.mjs')).barrier({ recovery: options.recovery, execution: options.execution }).catch(() => 'Waiting for capacity evidence.');
    if (blocked) return { canStart: false, reason: blocked, reasons: [blocked] };
    const tool = options.tool || 'claude';
    const locale = getLocale(options);
    const reasons = [];
    let oneAtATime = false;
    let rejected = false;
    let rejectReason = null;
    // Check minimum interval since the last task start globally. Issue #2015: do not let another tool queue bypass startup pacing; host CPU/RAM/disk metrics need time to settle before any next task starts.
    const lastStartTime = this.lastStartTime || null;
    if (lastStartTime) {
      const timeSinceLastStart = Date.now() - lastStartTime;
      if (timeSinceLastStart < QUEUE_CONFIG.MIN_START_INTERVAL_MS) {
        const waitMs = QUEUE_CONFIG.MIN_START_INTERVAL_MS - timeSinceLastStart;
        reasons.push(appendRemainingDuration(formatWaitingReason('min_interval', 0, 0, { locale }), waitMs, locale));
        this.recordThrottle('min_interval');
      }
    }
    // One deduplicated work snapshot drives all admission checks and display.
    const externalProcessing = await this.getExternalProcessingSnapshot([...Object.keys(this.queues), tool]);
    signal.throwIfAborted();
    if (externalProcessing.dockerIncomplete) reasons.push(lt('queue_inventory', {}, { locale }));
    const claudeProcessCount = externalProcessing.byTool.claude || 0;
    const codexProcessCount = externalProcessing.byTool.codex || 0;
    const agentProcessCount = externalProcessing.byTool.agent || 0;
    const qwenProcessCount = externalProcessing.byTool.qwen || 0;
    const geminiProcessCount = externalProcessing.byTool.gemini || 0;
    const hasRunningClaude = claudeProcessCount > 0;
    const hasRunningCodex = codexProcessCount > 0;
    const hasRunningQwen = qwenProcessCount > 0;
    const hasRunningGemini = geminiProcessCount > 0;
    // Calculate total processing count for system resources (all tools)
    // System resources (RAM, CPU, disk) apply to all tools
    const totalProcessing = externalProcessing.total;
    // Calculate Claude-specific processing count for Claude API limits
    // Only counts Claude items in queue + external claude processes
    // Non-Claude items don't count against Claude's one-at-a-time limit
    // See: https://github.com/link-assistant/hive-mind/issues/1159
    const claudeProcessingCount = claudeProcessCount;
    const codexProcessingCount = codexProcessCount;
    const qwenProcessingCount = qwenProcessCount;
    const geminiProcessingCount = geminiProcessCount;
    // Track claude_running as a metric (but don't add to reasons yet)
    if (hasRunningClaude) {
      this.recordThrottle('claude_running');
    }
    if (hasRunningCodex) {
      this.recordThrottle('codex_running');
    }
    if (hasRunningQwen) {
      this.recordThrottle('qwen_running');
    }
    if (hasRunningGemini) {
      this.recordThrottle('gemini_running');
    }
    // Check system resources with strategy support
    // System resources apply to ALL tools, not just Claude
    // See: https://github.com/link-assistant/hive-mind/issues/1155
    // See: https://github.com/link-assistant/hive-mind/issues/1253 (strategies)
    const resourceCheck = await this.checkSystemResources(totalProcessing, { locale, tool, recovery: options.recovery, work: externalProcessing, pausedCount: externalProcessing.paused?.length || 0 });
    signal.throwIfAborted();
    if (resourceCheck.rejected) {
      rejected = true;
      rejectReason = resourceCheck.rejectReason;
    }
    if (!resourceCheck.ok && !resourceCheck.rejected) {
      reasons.push(...resourceCheck.reasons);
    }
    if (resourceCheck.oneAtATime) {
      oneAtATime = true;
    }
    // Check API limits with strategy support (pass hasRunningClaude, claudeProcessingCount, and tool)
    // Claude limits use claudeProcessingCount (only Claude items), not totalProcessing
    // This allows non-Claude tasks to proceed when Claude limits are reached
    // See: https://github.com/link-assistant/hive-mind/issues/1159
    // See: https://github.com/link-assistant/hive-mind/issues/1253 (strategies)
    const hasRunningToolProcess = (externalProcessing.byTool[tool] || 0) > 0;
    const toolProcessingCount = externalProcessing.byTool[tool] || 0;
    const limitCheck = await this.checkApiLimits(hasRunningToolProcess, toolProcessingCount, tool, { locale, args: options.args, url: options.url, totalToolProcessing: toolProcessingCount });
    if (limitCheck.rejected) {
      rejected = true;
      rejectReason = limitCheck.rejectReason;
    }
    if (!limitCheck.ok && !limitCheck.rejected) {
      reasons.push(...limitCheck.reasons);
    }
    if (limitCheck.oneAtATime) {
      oneAtATime = true;
    }
    // "Claude process running" only blocks if there are OTHER reasons too
    // This allows parallel execution when limits are not exceeded
    if (hasRunningClaude && reasons.length > 0) {
      // Add claude_running info at the END (not beginning) of reasons
      // Since it's supplementary info, not the primary blocking reason
      // See: https://github.com/link-assistant/hive-mind/issues/1078
      reasons.push(`${formatWaitingReason('claude_running', claudeProcessCount, 0, { locale })} (${lt('queue_processes', { count: claudeProcessCount }, { locale })})`);
    }
    if (tool === 'codex' && hasRunningCodex && reasons.length > 0) {
      reasons.push(`${formatWaitingReason('codex_running', codexProcessCount, 0, { locale })} (${lt('queue_processes', { count: codexProcessCount }, { locale })})`);
    }
    if (tool === 'qwen' && hasRunningQwen && reasons.length > 0) {
      reasons.push(`${formatWaitingReason('qwen_running', qwenProcessCount, 0, { locale })} (${lt('queue_processes', { count: qwenProcessCount }, { locale })})`);
    }
    if (tool === 'gemini' && hasRunningGemini && reasons.length > 0) {
      reasons.push(`${formatWaitingReason('gemini_running', geminiProcessCount, 0, { locale })} (${lt('queue_processes', { count: geminiProcessCount }, { locale })})`);
    }
    const canStart = reasons.length === 0 && !rejected;
    if (!canStart && this.verbose) {
      if (rejected) {
        this.log(`Rejected: ${rejectReason}`);
      } else {
        this.log(`Cannot start: ${reasons.join(', ')}`);
      }
    }
    return {
      canStart,
      rejected,
      rejectReason,
      reason: reasons.length > 0 ? reasons.join('\n') : undefined,
      reasons,
      oneAtATime,
      toolProcessingCount,
      claudeProcesses: claudeProcessCount,
      codexProcesses: codexProcessCount,
      agentProcesses: agentProcessCount,
      qwenProcesses: qwenProcessCount,
      geminiProcesses: geminiProcessCount,
      isolatedProcesses: externalProcessing.isolatedTotal,
      totalProcessing,
      claudeProcessingCount,
      codexProcessingCount,
      qwenProcessingCount,
      geminiProcessingCount,
    };
  }
  /**
   * Check system resources (RAM, CPU, disk) using cached values.
   *
   * Issue #2175: the implementation lives in
   * lib/telegram/solve/queue.throttling.mjs so this file stays under the
   * 1350-line early-warning threshold (issue #1593).
   *
   * @param {number} totalProcessing - Total processing count (queue + external tool processes)
   * @param {object} [options]
   * @returns {Promise<{ok: boolean, reasons: string[], oneAtATime: boolean, rejected: boolean, rejectReason: string|null}>}
   */
  async checkSystemResources(totalProcessing = 0, options = {}) {
    return checkSystemResourcesImpl(this, totalProcessing, options);
  }
  /**
   * Check API limits (Claude, Codex, GitHub) using cached values.
   *
   * Issue #2175: the implementation lives in
   * lib/telegram/solve/queue.throttling.mjs so this file stays under the
   * 1350-line early-warning threshold (issue #1593).
   *
   * @param {boolean} hasRunningToolProcess
   * @param {number} toolProcessingCount
   * @param {string} tool
   * @param {object} [options]
   * @returns {Promise<{ok: boolean, reasons: string[], oneAtATime: boolean, rejected: boolean, rejectReason: string|null}>}
   */
  async checkApiLimits(hasRunningToolProcess = false, toolProcessingCount = 0, tool = 'claude', options = {}) {
    return checkApiLimitsImpl(this, hasRunningToolProcess, toolProcessingCount, tool, options);
  }
  /**
   * Record a throttle event for statistics
   * @param {string} reason
   */
  recordThrottle(reason) {
    this.stats.throttleReasons[reason] = (this.stats.throttleReasons[reason] || 0) + 1;
  }
  /**
   * Ensure consumer task is running
   */
  ensureConsumerRunning() {
    if (this.consumerTask) return;
    this.consumerTask = this.runConsumer();
    this.consumerTask.catch(error => {
      console.error('[solve_queue] Consumer error:', error);
      this.consumerTask = null;
    });
  }
  /**
   * Update item message in Telegram
   * @param {SolveQueueItem} item
   * @param {string} text
   * @param {boolean} trackUpdateTime - Whether to track this as a periodic update (default: true)
   * @returns {Promise<'updated'|'unchanged'|'rate_limited'|'failed'|'skipped'>}
   */
  async updateItemMessage(item, text, trackUpdateTime = true) {
    return queueEdit(item, () => renderItemMessage(this, item, text, trackUpdateTime, buildQueueItemTelegramOptions(item, this.verbose)));
  }
  /**
   * Check if an item's message should be updated periodically
   * @param {SolveQueueItem} item
   * @returns {boolean}
   */
  shouldUpdateMessage(item) {
    if (!item.messageInfo || !item.ctx) return false;
    if (!item.lastMessageUpdateTime) return true; // Never updated
    return Date.now() - item.lastMessageUpdateTime >= QUEUE_CONFIG.MESSAGE_UPDATE_INTERVAL_MS;
  }
  /**
   * Consumer loop - processes items from all tool queues
   *
   * With separate queues per tool:
   * - Each tool queue is checked independently
   * - Claude limits only affect Claude queue
   * - Agent queue can proceed even when Claude is blocked (and vice versa)
   * - The oldest startable item starts each cycle to preserve global pacing
   *
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   */
  async runConsumer() {
    this.log('Consumer started with separate tool queues');
    while (this.isRunning) {
      const finish = observeWork('consumer');
      try {
        // Check if all queues are empty
        if (this.getTotalQueueLength() === 0 || this.isIntakePausedFn?.()) {
          await this.sleep(QUEUE_CONFIG.CONSUMER_POLL_INTERVAL_MS);
          continue;
        }
        const startableItems = await this.findStartableItems();
        if (startableItems.length === 0) {
          // No items can start - update all queued items with their tool-specific waiting reasons
          await this.updateAllWaitingItems();
          this.log(`Throttled: no items can start from any tool queue`);
          await this.sleep(QUEUE_CONFIG.CONSUMER_POLL_INTERVAL_MS);
          continue;
        }
        let started = false;
        for (const startable of startableItems) {
          const { tool } = startable;
          const toolQueue = this.getToolQueue(tool);
          const candidate = startable.item;
          if (!toolQueue.includes(candidate)) continue;
          // Share the direct-start lock: selection can race another admission
          // while process/session discovery is awaiting I/O.
          const reservation = await this.reserveStartSlot({ tool, args: candidate.args, locale: candidate.locale, url: candidate.url });
          if (!reservation.startReserved) continue;
          if (this.isIntakePausedFn?.() || !this.isRunning || !toolQueue.includes(candidate)) {
            reservation.releaseStartReservation();
            continue;
          }
          const [item] = toolQueue.splice(toolQueue.indexOf(candidate), 1);
          started = true;
          // Update status to Starting
          item.setStarting();
          this.processing.set(item.id, item);
          reservation.releaseStartReservation();
          this.stats.totalStarted++;
          await this.updateItemMessage(item, formatStartingWorkSessionMessage({ infoBlock: item.infoBlock, locale: item.locale }));
          if (!this.isRunning || item.status === QueueItemStatus.CANCELLED) continue;
          this.audit?.('queue_dispatched', item);
          this.log(`Starting: ${item.toString()} from ${tool} queue`);
          // Execute in background
          this.executeItem(item).catch(error => {
            console.error(`[solve_queue] Execution error for ${item.id}:`, error);
          });
        }
        // A cancellation, drain or competing reservation can invalidate the
        // whole selection. Yield to timers and I/O before checking it again.
        if (!started && this.isRunning) await this.sleep(QUEUE_CONFIG.CONSUMER_POLL_INTERVAL_MS);
      } catch (error) {
        finish('error');
        this.log(`Admission unavailable (${error.name}), retrying next tick`);
        await this.sleep(QUEUE_CONFIG.CONSUMER_POLL_INTERVAL_MS);
      } finally {
        finish();
      }
    }
    this.log('Consumer stopped');
    this.consumerTask = null;
  }
  /**
   * Update waiting items with their tool and provider's waiting reasons.
   * Items blocked by a 'reject' strategy threshold are immediately rejected
   * and removed from the queue, since they cannot proceed and keeping them
   * queued would only confuse users (the queue is lost on restart anyway).
   *
   * @see https://github.com/link-assistant/hive-mind/issues/1078
   * @see https://github.com/link-assistant/hive-mind/issues/1555
   */
  async updateAllWaitingItems() {
    const rateLimitedChats = new Set();
    for (const [tool, toolQueue, delayed] of hostingQueues(this.queues)) {
      // Apply rejection only to tasks checked against the same quotas.
      // See: https://github.com/link-assistant/hive-mind/issues/1555
      const toolCheck = delayed ? {} : await this.canStartCommand({ tool, args: toolQueue[0].args, url: toolQueue[0].url, locale: toolQueue[0].locale || null });
      if (toolCheck.rejected) {
        await this.rejectAllItemsInQueue(tool, toolQueue, toolCheck.rejectReason);
        continue;
      }
      for (let i = 0; i < toolQueue.length; i++) {
        const item = toolQueue[i];
        if (item.status === QueueItemStatus.QUEUED || item.status === QueueItemStatus.WAITING) {
          const itemCheck = delayed || item.locale === (toolQueue[0]?.locale || null) ? toolCheck : await this.canStartCommand({ tool, args: item.args, url: item.url, locale: item.locale });
          const waitReason = item.nextAttemptAt > Date.now() ? escapeMarkdown(launchRetryReason(item)) || item.waitingReason : itemCheck.reason || lt('queue_waiting_in_queue', {}, { locale: item.locale });
          item.setWaiting(waitReason);
          const position = this.getToolQueue(tool).indexOf(item) + 1;
          if (!position) continue;
          // Issue #2571: CPU %, process counts and countdowns change the reason every cycle, so a
          // text comparison edited every card every minute and a big queue hit Telegram's 20
          // messages per minute group limit. Only a new kind of reason or a new position is news;
          // changed numbers wait for the periodic refresh.
          const changed = item.lastRenderedPosition !== position || waitingReasonSkeleton(item.lastRenderedReason) !== waitingReasonSkeleton(item.waitingReason);
          const chatKey = String(item.messageInfo?.chatId);
          if ((changed || this.shouldUpdateMessage(item)) && !rateLimitedChats.has(chatKey)) {
            const outcome = await withTelegramRequestPriority(TELEGRAM_PRIORITY_LOW, () => this.updateItemMessage(item, `${t('telegram.solve_waiting', { tool, position }, { locale: item.locale })}\n\n${item.infoBlock}\n\n*${t('telegram.reason_label', {}, { locale: item.locale })}:*\n${item.waitingReason}`));
            if (outcome === 'updated' || outcome === 'unchanged') {
              item.lastRenderedPosition = position;
              item.lastRenderedReason = item.waitingReason;
            }
            // The rest of this chat's cards would be refused too; they get their turn next cycle.
            if (outcome === 'rate_limited') rateLimitedChats.add(chatKey);
          }
        }
      }
    }
  }
  /**
   * Record how a launched item's detached session ended (issue #2823).
   *
   * A STARTED item only means the launch succeeded; the session keeps running
   * long after the queue forgets it. Without this, `/queue` listed running
   * tasks under Completed and never listed a session that failed after launch
   * under Failed. The session monitor calls this (via
   * `addSessionCompletionListener`) when a tracked session ends.
   *
   * Matched by session name, then by the root session of a kill-recovery chain,
   * then by the most recent launched item for the same URL without an outcome
   * (only for `solve` sessions: `/hive` sessions share repository URLs with
   * queued `/solve` items but never come from this queue).
   * A completion superseded by a kill-recovery session is ignored: the recovery
   * session carries `rootSessionName` and reports the real outcome later.
   *
   * @param {object} event
   * @param {string} event.sessionName
   * @param {string|null} [event.rootSessionName]
   * @param {string|null} [event.url]
   * @param {string|null} [event.tool]
   * @param {string|null} [event.command] - Monitored command (`solve`, `hive`, ...).
   * @param {number|null} [event.exitCode]
   * @param {string|null} [event.status]
   * @param {string|null} [event.supersededBy] - Recovery session that continues this work.
   * @returns {SolveQueueItem|null} The updated item, or null when none matched.
   */
  recordSessionCompletion({ reconciled = false, stopOutcome, resolvedIssueUrl, resolvedPullRequestUrl, sessionName = null, rootSessionName = null, url = null, tool = null, command = null, exitCode = null, status = null, supersededBy = null, killRecoveryOfSession = null } = {}) {
    const describe = `session ${sessionName}${rootSessionName && rootSessionName !== sessionName ? ` (root ${rootSessionName})` : ''} exit=${exitCode ?? 'null'} status=${status || 'null'}`;
    // Issue #4069: tasks waiting for this one move on once the outcome is recorded below.
    if (!reconciled) this.dependencies.handleSessionCompletion({ sessionName, rootSessionName, killRecoveryOfSession, exitCode, status, command, supersededBy });
    if (this.dependencies.size > 0) setImmediate(() => this.reconcileDependencies());
    if (supersededBy) {
      this.log(`Session completion ignored for ${describe}: continued by recovery session ${supersededBy}`);
      return null;
    }
    const names = new Set([sessionName, rootSessionName].filter(Boolean));
    const urlKey = !command || command === 'solve' ? normalizeQueueUrl(url) : null;
    let item = null;
    for (let i = this.completed.length - 1; i >= 0 && !item; i--) {
      if (names.has(this.completed[i].sessionName)) item = this.completed[i];
    }
    if (!item && !reconciled) item = reconcileUnconfirmedLaunch(this, names, exitCode);
    for (let i = this.completed.length - 1; i >= 0 && !item && urlKey; i--) {
      const candidate = this.completed[i];
      if (taskOperation(candidate) === 'solve' && !candidate.sessionOutcome && normalizeQueueUrl(candidate.url) === urlKey && (!tool || (candidate.tool || 'claude') === tool)) item = candidate;
    }
    if (!item) {
      // Issue #3469: a command that could start at once never became a queue item;
      // say so, or every directly started session reads like a lost one.
      this.log(`Session completion for ${describe} matches no launched queue item (expected for a session started directly, without queueing)`);
      return null;
    }
    if (stopOutcome && item.sessionOutcome) item.sessionOutcome.stopOutcome = stopOutcome;
    if (reconciled) return item;
    if (resolvedPullRequestUrl) item.resolvedPullRequestUrl = resolvedPullRequestUrl;
    if (resolvedIssueUrl) item.resolvedIssueUrl = resolvedIssueUrl;
    if (item.urlContext && resolvedIssueUrl !== undefined) item.urlContext.resolvedIssueUrl = resolvedIssueUrl;
    if (item.sessionOutcome && (!item.sessionOutcome.unconfirmed || !Number.isInteger(exitCode))) return item; // One verified terminal outcome per root.
    if (item.sessionOutcome?.unconfirmed) this.stats.totalSessionUnconfirmed--;
    const outcome = classifySessionOutcome({ exitCode, status, command });
    const { killed, signal, noChanges } = outcome;
    // Issue #3215: a solve that finished without changes (#3211) did not fail.
    const unconfirmed = !outcome.failed && !Number.isInteger(exitCode);
    const failed = outcome.failed && !noChanges;
    item.sessionOutcome = { ...(unconfirmed && { unconfirmed: true }), ...(stopOutcome && { stopOutcome }), failed, killed, noChanges, signal: signal?.signal || null, exitCode: Number.isInteger(exitCode) ? exitCode : null, status: status || null, sessionName, finishedAt: new Date() };
    if (unconfirmed) this.stats.totalSessionUnconfirmed = (this.stats.totalSessionUnconfirmed || 0) + 1;
    else if (failed) this.stats.totalSessionFailed = (this.stats.totalSessionFailed || 0) + 1;
    else if (noChanges) this.stats.totalSessionNoChanges = (this.stats.totalSessionNoChanges || 0) + 1;
    else this.stats.totalSessionSucceeded = (this.stats.totalSessionSucceeded || 0) + 1;
    this.log(`Session outcome recorded for ${item.toString()}: ${unconfirmed ? 'unconfirmed' : failed ? 'failed' : noChanges ? 'finished without changes' : 'succeeded'} (${describe})`);
    return item;
  }
  /** Keep a direct launch refusal in the same bounded history as queued failures. */
  recordLaunchFailure({ sessionName, executionUuid, url, tool, error }) {
    const item = new SolveQueueItem({ url, tool });
    item.sessionName = sessionName;
    item.executionUuid = executionUuid;
    item.setFailed(error);
    this.failed.push(item);
    while (this.failed.length > 100) this.failed.shift();
    this.stats.totalFailed++;
    this.reconcileDependencies();
  }
  async hydrateRecentFailures({ isQueued, ...options } = {}) {
    const events = await readLaunchFailedEvents({ ...options, finalAttemptsOnly: true });
    const queued = new Set();
    for (const { queueItemId: id } of events) if (id && (await isQueued?.(id))) queued.add(id);
    return hydrateFailedQueueItems({ queue: this, events, isQueued: id => queued.has(id), SolveQueueItemClass: SolveQueueItem });
  }
  /**
   * Execute a queue item
   * @param {SolveQueueItem} item
   */
  async executeItem(item) {
    const hold = () => this.updateItemMessage(item, escapeMarkdown('Recovering... Bot shutdown interrupted launch confirmation. Held for review. Check hive-manager tasks recover-queue --session ' + (item.sessionName || '[session unavailable]') + ' and execution history before retry.'));
    if (!this.isRunning || item.launchInFlight || item.nextAttemptAt > Date.now() || item.status === QueueItemStatus.CANCELLED) return;
    item.launchInFlight = true;
    try {
      if (this.executeCallback) {
        item.reservation = globalThis.crypto.randomUUID();
        if ((await item.ctx?.intake?.reserve?.(item.id, item.reservation)) === false) {
          this.log('Another consumer owns the launch for ' + item.id);
          return;
        }
        if (item.status === QueueItemStatus.CANCELLED) return;
        if (!this.isRunning) return;
        item.dispatchStarted = true;
        let result = await this.executeCallback(item);
        if (item.shutdownInterrupted) return;
        if (item.status === QueueItemStatus.CANCELLED) return;
        if (result?.stopRequested) {
          item.setCancelled();
          this.stats.totalCancelled++;
          this.rememberCancelled(item);
          return;
        }
        if (item.shutdownUnconfirmed && !result?.success) return await hold();
        item.executionUuid = result?.executionUuid;
        const sessionName = result?.success === false ? result.sessionId || 'unknown' : launchSession(result, item.command);
        if (!sessionName) {
          item.setFailed(unconfirmedLaunch, null, { unconfirmed: true });
          this.stats.totalFailed++;
          this.log('Launch unconfirmed for ' + item.id);
          await this.updateItemMessage(item, escapeMarkdown(unconfirmedLaunch));
          return;
        }
        // IMPORTANT: Save messageInfo BEFORE calling setStarted, because setStarted clears it
        // This was a bug where the final message update never happened because messageInfo was null
        // See: https://github.com/link-assistant/hive-mind/issues/1062
        const savedMessageInfo = item.messageInfo;
        // Issue #2154: a launch that never produced a container was still marked
        // STARTED, counted in `totalCompleted`, pushed onto `completed` and
        // logged as `Finished: […] (started)`. Three Formal AI tasks that never
        // ran therefore appear in the bot log as successful starts — a false
        // positive that hid the incident and contradicted `$ --list`, which had
        // no such sessions. A refused launch is a failure of the queue item.
        const launchFailed = Boolean(result) && result.success === false;
        if (launchFailed) {
          const failure = result.preparation;
          if (failure) {
            const { retry, history } = recordPreparation(item, failure);
            if (retry && !result.cancelled && item.status !== QueueItemStatus.CANCELLED) {
              item.sessionName = null;
              item.nextAttemptAt = Date.now() + 15000 * 2 ** (history.length - 1);
              item.setWaiting(escapeMarkdown(launchRetryReason(item)));
              if ((await item.ctx?.intake?.backoff?.(item, result)) === false) return;
              this.processing.delete(item.id);
              this.getToolQueue(item.tool).unshift(item);
              try {
                await this.publishRetry?.();
              } catch (error) {
                // A verified retry already has a durable receipt. Avoid recording
                // a second terminal outcome while it remains in the queue.
                this.log(`Retry snapshot unavailable (${error.name})`);
              }
              this.audit?.('queue_pending', item);
              await this.updateItemMessage(item, `⏳ ${item.waitingReason}\n\n${item.infoBlock}`);
              return;
            }
            if (history.length > 1) result = { ...result, error: `${result.error || 'Preparation failed'} Attempts: ${history.join(', ')}.` };
          }
          item.setFailed(result.error || result.output || 'the launch was refused before the container started', result);
          item.sessionName = sessionName === 'unknown' ? null : sessionName;
          item.messageInfo = null; // terminal status — stop tracking the message
          this.stats.totalFailed++;
          console.error(`[solve_queue] Item ${item.id} was not launched (session ${sessionName}): ${item.error}`);
        } else {
          // Update to Started status (terminal - forgets message tracking)
          item.setStarted(sessionName);
          this.audit?.('queue_started', item, result?.executionUuid);
          try {
            await item.ctx?.intake?.launch(sessionName, result?.executionUuid);
          } catch (error) {
            // The launch claim remains reserved. Never classify a running worker as failed.
            console.error('[intake] Launch receipt could not be updated. Reconcile before retry.', error.code || error.name);
          }
          this.stats.totalCompleted++;
        }
        // Final message update using saved messageInfo
        if (item.ctx && result && savedMessageInfo) {
          const { chatId, messageId } = savedMessageInfo;
          if (chatId) {
            try {
              let response;
              if (result.warning) {
                response = `⚠️ ${escapeMarkdown(result.warning)}\n\n${item.infoBlock}`;
              } else if (result.success) {
                const sessionInfo = { executionUuid: result.executionUuid || null, isolationBackend: result.isolationBackend || null, infoBlock: item.infoBlock };
                response = item.command === 'fix' ? formatLaunchedFixMessage({ sessionName, sessionInfo, locale: item.locale }) : formatExecutingWorkSessionMessage({ sessionName, ...sessionInfo, locale: item.locale });
              } else {
                // Issue #2154: a queued /solve that fails to launch reports the
                // same way as a direct one — with its session UUID and a note
                // that nothing was started, instead of a bare error dump.
                response = formatFailedLaunchMessage({
                  executionUuid: result.executionUuid,
                  commandName: item.command || 'solve',
                  sessionName: sessionName === 'unknown' ? null : sessionName,
                  isolationBackend: result.isolationBackend || null,
                  infoBlock: item.infoBlock,
                  error: result.error || result.output,
                  locale: item.locale,
                  listedInQueue: true,
                });
              }
              if (!(await updateProgress(item.ctx, { chat: { id: chatId }, message_id: messageId }, response, buildQueueItemTelegramOptions(item, this.verbose), { taskCard: true }))) console.error('[solve_queue] Failed to update message. Telegram delivery unconfirmed.');
            } catch (error) {
              // Log message edit failures for debugging
              // See: https://github.com/link-assistant/hive-mind/issues/1062
              console.error('[solve_queue] Failed to update message', diagnoseFailure('Telegram notification', error).message);
            }
          }
        }
      } else {
        item.setStarted('no-callback');
        this.stats.totalCompleted++;
      }
    } catch (error) {
      if (item.status === QueueItemStatus.CANCELLED) return;
      if (item.shutdownInterrupted) return;
      if (item.shutdownUnconfirmed) return await hold();
      const failure = diagnoseFailure('Queue dispatch', error, { attempt: (item.launchHistory?.length || 0) + 1 });
      item.setFailed(failure.publicMessage);
      this.stats.totalFailed++;
      console.error(`[solve_queue] Item failed: ${item.id}`, failure.message);
      // Try to update message with error
      const { chatId, messageId } = item.messageInfo || {};
      if (chatId && item.ctx) {
        try {
          const errorText = item.infoBlock ? `❌ ${escapeMarkdown(failure.publicMessage)}\n\n${item.infoBlock}` : `❌ ${escapeMarkdown(failure.publicMessage)}`;
          if (!(await updateProgress(item.ctx, { chat: { id: chatId }, message_id: messageId }, errorText, buildQueueItemTelegramOptions(item, this.verbose), { taskCard: true }))) console.error('[solve_queue] Failed to update error message. Telegram delivery unconfirmed.');
        } catch (editError) {
          // Log the edit failure for debugging
          // See: https://github.com/link-assistant/hive-mind/issues/1062
          console.error(`[solve_queue] Failed to update error message for item ${item.id}: ${diagnoseFailure('Telegram error notification', editError).message}`);
        }
      }
    } finally {
      delete item.identifying;
      delete item.dispatchStarted;
      delete item.launchInFlight;
      this.processing.delete(item.id);
      if (item.status === QueueItemStatus.STARTED) {
        this.completed.push(item);
      } else if (item.status === QueueItemStatus.FAILED) {
        this.audit?.('queue_failed', item);
        this.failed.push(item);
      }
      this.log(`Finished: ${item.toString()}`);
      // Limit history size
      while (this.completed.length > 100) this.completed.shift();
      while (this.failed.length > 100) this.failed.shift();
      // Issue #4069: a failed launch fails the tasks that wait for it.
      if (item.status === QueueItemStatus.FAILED || item.sessionOutcome) this.reconcileDependencies();
    }
  }
  /**
   * Sleep for specified milliseconds
   * @param {number} ms
   * @returns {Promise<void>}
   */
  sleep(ms) {
    return new Promise(resolve => {
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(this.wake, ms);
    });
  }
  /**
   * Stop the queue
   */
  stop({ shutdown = false } = {}) {
    this.log('Stopping queue...');
    this.isRunning = false;
    if (shutdown) {
      // No await between freezing selection and fencing the launcher. A
      // detached command may have produced effects even without a receipt.
      for (const item of this.processing.values()) {
        if (item.status !== QueueItemStatus.STARTING) continue;
        if ((item.dispatchStarted && !item.beforeLaunch) || (item.beforeLaunch && !item.beforeLaunch())) {
          item.shutdownUnconfirmed = true;
          continue;
        }
        item.shutdownInterrupted = true;
        item.interruptedReservation = item.reservation;
        item.setWaiting('Bot shutdown before launch');
        this.processing.delete(item.id);
        this.getToolQueue(item.tool).unshift(item);
      }
    }
    this.wake?.();
    this.dependencies.stop();
  }
  /**
   * Clear the limit cache
   */
  clearCache() {
    getLimitCache().clear();
    this.log('Limit cache cleared');
  }
  /**
   * Format queue status for display in /limits command
   * Shows per-tool queue breakdown with processing counts.
   *
   * Processing counts combine live executions and classified CLI jobs by task
   * identity, including queue items being launched.
   * When accessibleTools is provided, idle queues require accessible limits.
   *
   * Output format:
   * ```
   * Queues
   * claude (pending: 6, processing: 0)
   * agent (pending: 2, processing: 0)
   * ```
   *
   * @returns {Promise<string>}
   * @see https://github.com/link-assistant/hive-mind/issues/1159
   * @see https://github.com/link-assistant/hive-mind/issues/1267
   */
  async formatStatus(options = {}) {
    const locale = getLocale(options);
    const accessibleTools = options?.accessibleTools;
    const tools = new Set(options.strictTools ? accessibleTools : Object.keys(this.queues));
    if (!tools.size && options.strictTools) return '';
    const externalProcessing = await this.getExternalProcessingSnapshot([...tools]);
    const runningByTool = new Map();
    const pausedByTool = new Map();
    for (const { tool } of externalProcessing.items ?? []) runningByTool.set(tool, (runningByTool.get(tool) ?? 0) + 1);
    for (const { tool } of externalProcessing.paused ?? []) pausedByTool.set(tool, (pausedByTool.get(tool) ?? 0) + 1);
    if (accessibleTools && !options.strictTools) {
      for (const tool of [...accessibleTools, ...Object.keys(externalProcessing.byTool), ...runningByTool.keys(), ...pausedByTool.keys()]) tools.add(tool);
    }
    const rows = [];
    for (const tool of tools) {
      const pending = this.queues[tool]?.length ?? 0;
      const processing = externalProcessing.byTool[tool] ?? runningByTool.get(tool) ?? 0;
      const paused = pausedByTool.get(tool) ?? 0;
      if (accessibleTools && !accessibleTools.has(tool) && !pending && !processing && !paused) continue;
      const docker = externalProcessing.items?.filter(item => item.tool === tool && item.source === 'docker') || [];
      const untracked = docker.filter(item => item.untracked).length;
      const source = docker.length ? ', Docker: ' + docker.length + (untracked ? ', ' + lt('queue_untracked', {}, { locale }) + ': ' + untracked : '') : '';
      const pausedLabel = paused ? `, ⏸ ${lt('queue_paused', {}, { locale })}: ${paused}` : '';
      options?.onVisibleTool?.(tool);
      rows.push(`${tool} (${lt('queue_pending', {}, { locale })}: ${pending}, ${lt('queue_processing', {}, { locale })}: ${processing}${source}${pausedLabel})\n`);
    }
    if (externalProcessing.dockerIncomplete) rows.push(lt('queue_inventory', {}, { locale }) + '\n');
    return rows.length ? `${lt('queues', {}, { locale })}\n${rows.join('')}` : '';
  }
  async formatDetailedStatus(options = {}) {
    const locale = getLocale(options);
    // Currently-executing detached sessions (with issue/PR URLs). These are the
    // real running tasks; the queue's own `processing` Map is emptied once a task
    // is dispatched, so without this the executing items are never listed (#1837).
    const work = await this.getExternalProcessingSnapshot();
    const runningSessionItems = work.items;
    // Section labels: each per-tool sub-list uses a capitalized heading.
    const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
    const labels = {
      pending: cap(lt('queue_pending', {}, { locale })),
      processing: cap(lt('queue_processing', {}, { locale })),
      paused: cap(lt('queue_paused', {}, { locale })),
      completed: cap(lt('queue_completed', {}, { locale })),
      failed: cap(lt('queue_failed', {}, { locale })),
    };
    // Group the (globally-capped) completed/failed history by tool so each tool
    // queue shows its own Completed/Failed list (issue #1891 follow-up).
    const completedByTool = groupQueueItemsByTool(this.completed);
    const failedByTool = groupQueueItemsByTool(this.failed);
    let message = `📋 *${lt('solve_queue_status', {}, { locale })}*\n\n`;
    const max = QUEUE_CONFIG.MAX_DISPLAY_ITEMS_PER_QUEUE;
    if (work.dockerIncomplete) message += lt('queue_inventory', {}, { locale }) + '\n';
    const totals = { pending: 0, processing: 0, completed: 0, failed: 0 };
    // Every tool with *any* activity (queued, processing, or in history) so
    // per-tool history shows even after a tool's live queue has drained.
    const tools = [...new Set([...Object.keys(this.queues), ...Object.keys(completedByTool), ...Object.keys(failedByTool)])];
    for (const tool of tools) {
      const toolQueue = this.queues[tool] || [];
      const pending = toolQueue.length;
      // The snapshot already merged queue launches, tracked executions and
      // foreground task trees. Preserve those identities in the detailed list.
      const executing = collectExecutingItems({ sessionItems: runningSessionItems, tool, byExecution: true });
      const paused = collectExecutingItems({ sessionItems: work.paused || [], tool, byExecution: true });
      // Issue #2823: a launch is not a completion. A task that is still
      // executing is listed only under Processing, and a session that failed
      // after launch is listed under Failed.
      const { completed, failed, executingHidden } = partitionQueueHistory({ completed: completedByTool[tool] || [], failed: failedByTool[tool] || [], executing: [...executing, ...paused], locale });
      const historical = failed.filter(item => item.historical).length;
      if (executingHidden.length > 0 || historical || failed.length !== (failedByTool[tool] || []).length) {
        const afterLaunch = failed.filter(item => item.sessionOutcome?.failed && item.sessionOutcome.status !== 'launch-failed').length;
        this.log(`Detailed status ${tool}: ${executing.length} executing, ${executingHidden.length} launched item(s) still executing hidden from Completed, ${completed.length} completed, ${failed.length} failed (${afterLaunch} after launch, ${historical} restored)`);
      }
      totals.pending += pending;
      totals.processing += executing.length;
      totals.completed += completed.length;
      totals.failed += failed.length;
      // Skip tools with nothing to show in any list.
      if (pending === 0 && executing.length === 0 && paused.length === 0 && completed.length === 0 && failed.length === 0) continue;
      const pendingItems = toolQueue.map(item => ({ sessionName: item.sessionName, url: item.url, ...linkedIssue(item), waitMs: item.getWaitTime(), retryReason: launchRetryReason(item), waitingReason: item.waitingReason }));
      message += formatQueueToolSection({ tool, executing, paused, pendingItems, completed, failed, labels, max, locale });
    }
    message += this.formatWaitingForTasksSection({ locale }); // #4069: tasks that wait for other tasks
    // Issue #2823: the summary counts what the lists above show. It used to
    // print the number of successful *launches* as "Completed" and never
    // counted sessions that failed after launch.
    message += `${labels.pending}: ${totals.pending}, ${labels.processing}: ${totals.processing}, ${work.paused?.length ? `⏸ ${labels.paused}: ${work.paused.length}, ` : ''}${labels.completed}: ${totals.completed}, ${labels.failed}: ${totals.failed}\n`;
    return message;
  }
}
// Issue #4069: release/fail/lookup methods for items that wait for other tasks.
installSolveQueueDependencyMethods(SolveQueue);
/**
 * Global queue instance (singleton)
 */
let globalQueue = null;
/**
 * Get or create the global solve queue instance
 * @param {Object} options - Queue options
 * @returns {SolveQueue}
 */
export function getSolveQueue(options = {}) {
  if (!globalQueue) {
    globalQueue = new SolveQueue(options);
  } else if (options.verbose !== undefined) {
    globalQueue.verbose = options.verbose;
  }
  return globalQueue;
}
/**
 * Reset the global queue (useful for testing)
 */
export function resetSolveQueue() {
  if (globalQueue) {
    globalQueue.stop();
    globalQueue = null;
  }
}
/**
 * Create an execute callback for the queue
 * @param {Function} executeStartScreen - Function to execute start-screen command
 * @param {Function} [trackSessionFn] - Optional function to track session for completion notifications
 * @returns {Function} Execute callback for queue items
 */
export function createQueueExecuteCallback(executeStartScreen, trackSessionFn) {
  return async item => {
    const result = await observeLaunch(() => executeStartScreen(item.command || 'solve', item.args), false);
    if (trackSessionFn) {
      const session = launchSession(result, item.command || 'solve');
      if (session) {
        const exitMarkerPath = parseScreenExitMarkerPath(result.output, session);
        trackSessionFn(session, {
          ...(exitMarkerPath && { exitMarkerPath }),
          chatId: item.ctx?.chat?.id,
          ...(item.ctx?.message?.message_id && { replyToMessageId: item.ctx.message.message_id }),
          messageId: item.messageInfo?.messageId,
          ...(item.ctx?.message?.business_connection_id && { businessConnectionId: item.ctx.message.business_connection_id }),
          messageThreadId: item.messageInfo?.messageThreadId ?? item.ctx?.message?.message_thread_id ?? null,
          startTime: new Date(),
          url: item.url,
          operation: taskOperation(item),
          command: item.command || 'solve',
          commandAlias: item.commandAlias || null,
          tool: item.tool || 'claude',
          infoBlock: item.infoBlock,
          args: Array.isArray(item.args) ? [...item.args] : undefined,
          // #1688: propagate URL context and requester to completion.
          urlContext: item.urlContext || null,
          ...linkedIssue(item),
          requesterUserId: item.requesterUserId ?? null,
          // #594: carry the start-of-task limits snapshot to completion.
          showLimits: item.showLimits === true,
          limitsAtStart: item.limitsAtStart || null,
          locale: item.locale || null,
        });
      }
    }
    return result;
  };
}
/**
 * Get count of tracked isolated sessions that are still executing according
 * to `$ --status`. Queue display combines this with pgrep counts using max().
 *
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, sessions: string[], byTool: Object}>}
 */
export async function getRunningIsolatedSessions(verbose = false) {
  try {
    const { getRunningTrackedIsolationSessions } = await import('../../sessions/monitor/index.mjs');
    return await getRunningTrackedIsolationSessions(verbose);
  } catch (error) {
    if (verbose) {
      console.error(`[VERBOSE] /queue error getting isolated sessions:`, error.message);
    }
    return { count: 0, sessions: [], byTool: {} };
  }
}
export default {
  SolveQueue,
  SolveQueueItem,
  getSolveQueue,
  resetSolveQueue,
  getRunningProcesses,
  getRunningClaudeProcesses,
  getRunningAgentProcesses,
  getRunningCodexProcesses,
  getRunningQwenProcesses,
  getRunningGeminiProcesses,
  getRunningIsolatedSessions,
  createQueueExecuteCallback,
  formatDuration,
  QUEUE_CONFIG,
  QueueItemStatus,
};
