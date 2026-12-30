#!/usr/bin/env node
/**
 * Progress Monitoring Library
 *
 * [EXPERIMENTAL] This module provides live progress monitoring for work sessions
 * by tracking TODO list updates and reflecting them in PR comments or descriptions.
 *
 * Display modes:
 * - "comment" (default): Creates a per-session PR comment with updatable progress section
 * - "pr": Updates the PR description with a live progress section
 *
 * Features:
 * - Tracks TODO list state from TodoWrite tool calls
 * - Calculates progress percentage (completed/total)
 * - Generates progress bar visualization
 * - Task list is always shown expanded (never collapsible)
 *
 * Usage:
 *   const { createProgressMonitor } = await import('./progress-monitoring.mjs');
 *   const monitor = createProgressMonitor({ owner, repo, prNumber, $, log, displayMode: 'comment' });
 *   await monitor.updateProgress(todos);
 *
 * @module lib/github/solve/progress-monitoring.mjs
 * @experimental
 */

// Issue #1625: centralized markers + tracking helpers so the live-progress
// comment is excluded from --auto-attach-solution-summary's AI-comment check.
import { LIVE_PROGRESS_SECTION_START_MARKER, LIVE_PROGRESS_SECTION_END_MARKER, postTrackedComment, recoverTrackedComment } from '../comments/tool-comments.mjs';
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';

import { wrapDollarWithGhRetry as _wrapDollarWithGhRetry } from '../rate-limit.mjs'; // rate-limit marker (#1726): gh API calls flow through $ wrapped by caller
import { quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #2135: keep large read-only probe payloads out of the attached log
/**
 * Configuration constants for progress monitoring
 */
const CONFIG = {
  // Progress bar width in characters
  PROGRESS_BAR_WIDTH: 30,
  // Progress bar characters
  PROGRESS_CHAR_FILLED: '█',
  PROGRESS_CHAR_EMPTY: '░',
  // Marker comments for identifying the progress section (imported from
  // lib/github/comments/tool-comments.mjs — single source of truth).
  PROGRESS_SECTION_START: LIVE_PROGRESS_SECTION_START_MARKER,
  PROGRESS_SECTION_END: LIVE_PROGRESS_SECTION_END_MARKER,
  // Minimum interval between PR description updates (in ms)
  MIN_UPDATE_INTERVAL: 10000, // 10 seconds to avoid rate limiting
  // Valid display modes
  DISPLAY_MODES: ['comment', 'pr'],
  // Default display mode when enabled without explicit value
  DEFAULT_DISPLAY_MODE: 'comment',
};

/**
 * Generate a progress bar visualization
 *
 * @param {number} percentage - Progress percentage (0-100)
 * @param {number} width - Width of the progress bar in characters
 * @returns {string} Progress bar string
 */
const generateProgressBar = (percentage, width = CONFIG.PROGRESS_BAR_WIDTH) => {
  const clamped = Math.max(0, Math.min(100, percentage));
  const filled = Math.round((clamped / 100) * width);
  const empty = width - filled;
  return CONFIG.PROGRESS_CHAR_FILLED.repeat(filled) + CONFIG.PROGRESS_CHAR_EMPTY.repeat(empty);
};

/**
 * Calculate progress statistics from TODO list
 *
 * @param {Array<Object>} todos - Array of TODO items with status property
 * @returns {Object} Progress statistics
 */
const calculateProgress = todos => {
  if (!todos || !Array.isArray(todos) || todos.length === 0) {
    return {
      total: 0,
      completed: 0,
      inProgress: 0,
      pending: 0,
      percentage: 0,
    };
  }

  const total = todos.length;
  const completed = todos.filter(t => t.status === 'completed').length;
  const inProgress = todos.filter(t => t.status === 'in_progress').length;
  const pending = todos.filter(t => t.status === 'pending').length;
  const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;

  return { total, completed, inProgress, pending, percentage };
};

/**
 * Format TODO list for display
 *
 * @param {Array<Object>} todos - Array of TODO items
 * @param {number} maxDisplay - Maximum number of TODOs to show (0 for all)
 * @returns {string} Formatted TODO list
 */
const formatTodoList = (todos, maxDisplay = 0) => {
  if (!todos || todos.length === 0) {
    return '_No tasks yet_';
  }

  const getStatusIcon = status => {
    switch (status) {
      case 'completed':
        return '[x]';
      case 'in_progress':
        return '[~]';
      case 'pending':
        return '[ ]';
      default:
        return '[ ]';
    }
  };

  let todosToShow = todos;
  if (maxDisplay > 0 && todos.length > maxDisplay) {
    const half = Math.floor(maxDisplay / 2);
    const firstHalf = todos.slice(0, half);
    const secondHalf = todos.slice(-half);
    const skipped = todos.length - maxDisplay;

    todosToShow = [...firstHalf, { content: `_...and ${skipped} more tasks_`, status: 'info' }, ...secondHalf];
  }

  return todosToShow
    .map(todo => {
      if (todo.status === 'info') {
        return `- ${todo.content}`;
      }
      return `- ${getStatusIcon(todo.status)} ${todo.content}`;
    })
    .join('\n');
};

/**
 * Generate the progress section markdown (never collapsible)
 *
 * @param {Array<Object>} todos - Array of TODO items
 * @param {string} sessionId - Work session identifier (optional)
 * @returns {string} Progress section markdown
 */
const generateProgressSection = (todos, sessionId = null) => {
  const stats = calculateProgress(todos);
  const progressBar = generateProgressBar(stats.percentage);
  const timestamp = new Date().toISOString();

  return `${CONFIG.PROGRESS_SECTION_START}
## 📊 Live Progress Monitor

**Session:** ${sessionId || 'Current'}
**Last Updated:** ${timestamp}

### Progress: ${stats.percentage}% Complete

\`\`\`
${progressBar} ${stats.percentage}%
\`\`\`

**Tasks:** ${stats.completed}/${stats.total} completed · ${stats.inProgress} in progress · ${stats.pending} pending

📋 **Task List** (${stats.total} total)

${formatTodoList(todos)}

${CONFIG.PROGRESS_SECTION_END}`;
};

/**
 * Normalize the display mode value.
 * - false/falsy → null (disabled)
 * - true or "true" → default mode ("comment")
 * - "comment" or "pr" → that mode
 *
 * @param {*} value - Raw option value
 * @returns {string|null} Normalized display mode or null if disabled
 */
export const normalizeDisplayMode = value => {
  if (!value || value === 'false') return null;
  if (value === true || value === 'true') return CONFIG.DEFAULT_DISPLAY_MODE;
  const mode = String(value).toLowerCase();
  if (CONFIG.DISPLAY_MODES.includes(mode)) return mode;
  // Unknown value falls back to default
  return CONFIG.DEFAULT_DISPLAY_MODE;
};

/**
 * Create a progress monitor instance
 *
 * @param {Object} options - Configuration options
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {number} options.prNumber - Pull request number
 * @param {Function} options.$ - Zx executor function
 * @param {Function} options.log - Logging function
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {string} options.sessionId - Work session identifier
 * @param {string} options.displayMode - Display mode: "comment" or "pr"
 * @returns {Object} Progress monitor instance
 */
export const createProgressMonitor = ({ owner, repo, prNumber, $, log, verbose = false, sessionId = null, displayMode = 'comment' }) => {
  const state = {
    lastUpdate: 0,
    currentTodos: null,
    sessionId: sessionId || `session-${Date.now()}`,
    commentId: null, // For comment mode: the ID of the progress comment to update
    displayMode: displayMode || CONFIG.DEFAULT_DISPLAY_MODE,
  };

  let pendingCreation = null;
  let inFlight = false;
  const updateProgressComment = async body => {
    const target = { $, owner, repo, targetNumber: prNumber };
    if (pendingCreation) {
      state.commentId = await recoverTrackedComment({ ...target, ...pendingCreation });
      if (!state.commentId) return false;
      pendingCreation = null;
    }
    const since = Date.now();
    const posted = await postTrackedComment({ ...target, body, commentId: state.commentId, verifyReceipt: true });
    if (!posted.ok || !posted.commentId) {
      if (!state.commentId && posted.uncertain) pendingCreation = { body, since };
      return false;
    }
    state.commentId = posted.commentId;
    return true;
  };

  const readBody = async () => {
    const result = await quietProbe($, { signal: AbortSignal.timeout(120_000) })`gh pr view ${prNumber} --repo ${owner}/${repo} --json body`;
    if (result.code !== 0) throw new Error('PR description unavailable');
    const row = JSON.parse(result.stdout.toString());
    if (typeof row?.body !== 'string' || row.errors || row.error || row.message) throw new Error('Invalid PR description');
    return row.body;
  };

  const updateProgressPrDescription = async section => {
    const current = await readBody();
    const start = CONFIG.PROGRESS_SECTION_START;
    const end = CONFIG.PROGRESS_SECTION_END;
    const left = current.indexOf(start);
    const right = current.indexOf(end);
    if (left !== current.lastIndexOf(start) || right !== current.lastIndexOf(end) || (left === -1 ? right !== -1 : right <= left)) throw new Error('Invalid progress markers');
    const prefix = left < 0 ? current + '\n\n' : current.slice(0, left);
    const suffix = right < 0 ? '' : current.slice(right + end.length);
    const sanitizedBody = await sanitizeForPublication(prefix + section + suffix);
    // Never silently rewrite surrounding prose or overwrite an observed edit.
    if (!sanitizedBody.startsWith(prefix) || !sanitizedBody.endsWith(suffix) || (await readBody()) !== current) return false;
    try {
      await $({ stdin: sanitizedBody, mirror: false, signal: AbortSignal.timeout(120_000) })`gh pr edit ${prNumber} --repo ${owner}/${repo} --body-file -`;
    } catch {
      // A disconnected client can still have committed the edit. Verify once.
      if (verbose) await log('Progress edit interrupted. Checking the PR description.', { verbose: true });
    }
    return (await readBody()) === sanitizedBody;
  };

  /**
   * Update progress using the configured display mode
   *
   * @param {Array<Object>} todos - Array of TODO items
   * @param {boolean} force - Force update even if within rate limit interval
   * @returns {Promise<boolean>} True if update was successful
   */
  const updateProgress = async (todos, force = false) => {
    const now = Date.now();

    // Rate limiting: don't update too frequently unless forced
    if (!force && now - state.lastUpdate < CONFIG.MIN_UPDATE_INTERVAL) {
      if (verbose) {
        await log(`⏭️  Skipping progress update (rate limited, ${Math.round((CONFIG.MIN_UPDATE_INTERVAL - (now - state.lastUpdate)) / 1000)}s remaining)`, { verbose: true });
      }
      return false;
    }

    if (inFlight || !Array.isArray(todos) || todos.some(todo => typeof todo?.content !== 'string')) return false;
    inFlight = true;
    state.currentTodos = todos;
    const pr = state.displayMode === 'pr';
    const label = pr ? 'PR progress' : 'progress comment';
    try {
      const section = generateProgressSection(todos, state.sessionId);
      if (section.split(CONFIG.PROGRESS_SECTION_START).length !== 2 || section.split(CONFIG.PROGRESS_SECTION_END).length !== 2) throw new Error('Conflicting progress markers');
      const updated = pr ? await updateProgressPrDescription(section) : await updateProgressComment(section);
      if (!updated) throw new Error('Unverified update');
      state.lastUpdate = Date.now();
      const stats = calculateProgress(todos);
      await log(`📊 Updated ${label}: ${stats.percentage}% (${stats.completed}/${stats.total} tasks completed)`);
      return true;
    } catch (error) {
      if (verbose) await log(error instanceof SyntaxError ? 'Invalid progress response JSON' : sanitizeTerminalText(String(error?.message || error)).slice(0, 500), { verbose: true });
      await log(`⚠️ Could not verify ${label} on PR #${prNumber}. Check the current content before retrying.`);
      return false;
    } finally {
      inFlight = false;
    }
  };

  /**
   * Get current progress statistics
   *
   * @returns {Object} Current progress statistics
   */
  const getStats = () => {
    return calculateProgress(state.currentTodos);
  };

  /**
   * Generate progress section without updating
   *
   * @param {Array<Object>} todos - Array of TODO items
   * @returns {string} Progress section markdown
   */
  const generateSection = todos => {
    return generateProgressSection(todos, state.sessionId);
  };

  /**
   * Process a tool stream event, detecting Claude TodoWrite or Codex todo_list
   * updates and updating progress automatically.
   *
   * @param {Object} data - Parsed JSON event from Claude CLI stream
   * @param {boolean} force - Force update even if within rate limit interval
   * @returns {Promise<boolean>} True if a progress update was triggered
   */
  const processStreamEvent = async (data, force = false) => {
    if (!data || typeof data !== 'object') return false;
    let updated = false;
    // Pattern 1: assistant event with tool_use containing TodoWrite input
    if (data.type === 'assistant' && data.message?.content) {
      const contentItems = Array.isArray(data.message.content) ? data.message.content : [data.message.content];
      for (const item of contentItems) {
        if (item?.type === 'tool_use' && item.name === 'TodoWrite' && item.input?.todos) {
          updated = await updateProgress(item.input.todos, force);
        }
      }
    }
    // Pattern 2: user event with tool_use_result containing newTodos (confirmation)
    if (data.type === 'user' && data.tool_use_result?.newTodos) {
      updated = await updateProgress(data.tool_use_result.newTodos, force);
    }
    // Pattern 3: Codex item event with todo_list payload
    if ((data.type === 'item.started' || data.type === 'item.updated' || data.type === 'item.completed') && data.item?.type === 'todo_list' && Array.isArray(data.item.items)) {
      const todos = data.item.items.map(todo => ({
        status: todo?.completed ? 'completed' : 'pending',
        content: todo?.text || '',
      }));
      updated = await updateProgress(todos, force);
    }
    return updated;
  };

  return {
    updateProgress,
    processStreamEvent,
    getStats,
    generateSection,
    get currentTodos() {
      return state.currentTodos;
    },
    get sessionId() {
      return state.sessionId;
    },
    get displayMode() {
      return state.displayMode;
    },
    get commentId() {
      return state.commentId;
    },
  };
};

/**
 * Initialize progress monitoring if enabled. Returns null if disabled or missing PR info.
 * Logs status to the provided log function. Designed to minimize integration lines in lib/agents/tools/claude.mjs.
 *
 * @param {Object} argv - Parsed CLI arguments (needs workingSessionLiveProgress)
 * @param {Object} context - { owner, repo, prNumber, $, log }
 * @returns {Promise<Object|null>} Progress monitor instance or null
 */
export const initProgressMonitoring = async (argv, { owner, repo, prNumber, $, log }) => {
  const displayMode = normalizeDisplayMode(argv.workingSessionLiveProgress);
  if (!displayMode) return null;
  if (!owner || !repo || !prNumber) {
    await log('⚠️ Live progress monitoring: Disabled - missing PR info', { verbose: true });
    return null;
  }
  const monitor = createProgressMonitor({ owner, repo, prNumber, $, log, verbose: argv.verbose, sessionId: `session-${Date.now()}`, displayMode });
  await log(`📊 Live progress monitoring: ENABLED (mode: ${displayMode}, session: ${monitor.sessionId})`, { verbose: true });
  return monitor;
};

/**
 * Export utility functions for testing and standalone use
 */
export const utils = {
  generateProgressBar,
  calculateProgress,
  formatTodoList,
  generateProgressSection,
  CONFIG,
};
