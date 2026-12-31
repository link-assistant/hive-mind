/**
 * Pure process/session correlation helpers for cleanup process diagnostics
 * (issue #1851).
 *
 * This module intentionally avoids /proc, screen, filesystem, and network
 * access. The OS layer supplies process records and start-command session
 * metadata; this file only parses, matches, redacts, and formats.
 */

import path from 'node:path';

import { extractTaskRefsFromCommand } from '../cli/cleanup/index.mjs';
import { buildUrl } from '../git-hosting/hosts.mjs';
import { QUEUE_TOOLS as AGENT_KINDS, foregroundTool } from '../queue/work.mjs';
import { sanitizeTerminalText } from '../logging/sanitize/credential-sanitization-core.mjs';

const RUNNING_STATUSES = new Set(['executing', 'running']);
const TERMINAL_STATUSES = new Set(['executed', 'completed', 'failed', 'cancelled', 'canceled', 'error']);

function taskUrlFromRef(ref) {
  if (!Number.isSafeInteger(ref?.number) || ref.number <= 0) return null;
  return buildUrl(ref);
}

function firstTaskUrl(text) {
  const refs = extractTaskRefsFromCommand(text || '');
  return taskUrlFromRef(refs[0]);
}

function normalizeWhitespace(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toPositiveInteger(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^[1-9]\d*$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeProcessIds(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, raw] of Object.entries(value)) {
    const number = toPositiveInteger(raw);
    if (number) out[key] = number;
  }
  return out;
}

function normalizePath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  return path.normalize(value).replace(/\/+$/, '') || null;
}

function isPathInside(candidate, parent) {
  const child = normalizePath(candidate);
  const root = normalizePath(parent);
  if (!child || !root) return false;
  return child === root || child.startsWith(root + path.sep);
}

function readFlagValue(command, flag) {
  if (!command) return null;
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)("([^"]+)"|'([^']+)'|\\S+)`, 'i');
  const match = command.match(re);
  return match ? (match[2] || match[3] || match[1] || '').replace(/^["']|["']$/g, '') : null;
}

function extractWorkspace(text) {
  if (!text) return null;
  const clean = value => {
    const raw = String(value || '')
      .trim()
      .replace(/^["']|["']$/g, '');
    const tmpMatch = raw.match(/\/tmp\/gh-issue-solver-[A-Za-z0-9._-]+/);
    if (tmpMatch) return normalizePath(tmpMatch[0]);
    return normalizePath(raw.split(/\\n|\s/)[0]);
  };
  const patterns = [/Your prepared working directory:\s*([^\r\n]+)/i, /Creating temporary directory:\s*([^\r\n]+)/i, /Cloning into ['"]([^'"]+)['"]/i, /\bworking directory:\s*([^\r\n]+)/i, /\bworkspace(?: directory)?:\s*([^\r\n]+)/i, /\((?:cd|pushd)\s+["']?([^"')\s]+)["']?\s+&&/i, /(\/tmp\/gh-issue-solver-[A-Za-z0-9._-]+)/];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    const value = match?.[1] ? clean(match[1]) : null;
    if (value) return normalizePath(value);
  }
  return null;
}

function detectTool(command, text) {
  const fromFlag = readFlagValue(command, '--tool');
  if (fromFlag) return String(fromFlag).toLowerCase();
  const haystack = `${command || ''}\n${text || ''}`.toLowerCase();
  for (const kind of AGENT_KINDS) {
    if (new RegExp(`\\b${kind}\\b`, 'i').test(haystack)) return kind;
  }
  return null;
}

export function detectAgentKind(processRecord) {
  const argv = processRecord?.argv || String(processRecord?.cmdline || processRecord?.exe || processRecord?.commandName || '').split(/\s+/);
  return foregroundTool({ argv, commandName: processRecord?.commandName });
}

/**
 * Synchronous redaction for process command lines and log snippets. Process
 * debugging runs inside cleanup, so it cannot rely on async full-log
 * sanitizers. Issues #3739/#3740: the rules are the shared synchronous
 * @link-foundation/sensitive-data-sanitizer engine, so command lines get the
 * same coverage (vendor formats, `Authorization: <scheme> <value>` with the
 * scheme kept, `--token=` flags, credential environment values) as logs.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactProcessText(text) {
  return sanitizeTerminalText(String(text ?? ''));
}

/**
 * Extract useful metadata from a start-command isolation log. The logs commonly
 * contain the original command, the temporary worktree path, and the command
 * that launches the selected agent.
 *
 * @param {{logPath?: string|null, text?: string|null, sessionId?: string|null}} input
 * @returns {{sessionId: string|null, command: string|null, taskUrl: string|null, workspace: string|null, tool: string|null, logPath: string|null}}
 */
export function parseStartCommandLogMetadata(input = {}) {
  const logPath = input.logPath || null;
  const text = String(input.text || '');
  const command = text.match(/^Command:\s*(.+)$/im)?.[1]?.trim() || null;
  const sessionId = input.sessionId || (logPath ? path.basename(logPath).replace(/\.[^.]+$/, '') : null) || null;

  const taskUrl = firstTaskUrl(command) || firstTaskUrl(text);
  const workspace = extractWorkspace(text);
  const tool = detectTool(command, text);

  return {
    sessionId,
    command: command ? redactProcessText(command) : null,
    taskUrl,
    workspace,
    tool,
    logPath,
  };
}

function normalizeSession(input) {
  const command = input?.command ? String(input.command) : null;
  const status = input?.status ? String(input.status).toLowerCase() : null;
  const processIds = normalizeProcessIds(input?.processIds);
  const sessionId = input?.sessionId || input?.uuid || input?.id || null;
  const sessionName = input?.sessionName || input?.screenSessionName || sessionId || null;
  const taskUrl = input?.taskUrl || firstTaskUrl(command);
  const live = input?.live === true || RUNNING_STATUSES.has(status);

  return {
    ...input,
    sessionId,
    uuid: input?.uuid || sessionId,
    sessionName,
    screenSessionName: input?.screenSessionName || sessionName,
    status,
    command: command ? redactProcessText(command) : null,
    taskUrl,
    workspace: normalizePath(input?.workspace || input?.workingDirectory || null),
    tool: input?.tool ? String(input.tool).toLowerCase() : detectTool(command, command),
    logPath: input?.logPath || null,
    processIds,
    live,
  };
}

function normalizeProcess(input) {
  return {
    ...input,
    pid: toPositiveInteger(input?.pid),
    ppid: toPositiveInteger(input?.ppid),
    pgid: toPositiveInteger(input?.pgid) || null,
    sid: toPositiveInteger(input?.sid) || null,
    state: input?.state || null,
    commandName: input?.commandName || null,
    cmdline: normalizeWhitespace(input?.cmdline || input?.command || ''),
    cwd: normalizePath(input?.cwd || null),
    exe: input?.exe || null,
    screenSessionName: input?.screenSessionName || null,
  };
}

function scoreSessionMatch(processRecord, session, agentKind, args) {
  const reasons = [];
  const processIdValues = new Set(Object.values(session.processIds || {}).filter(Boolean));

  if (processIdValues.has(processRecord.pid)) reasons.push('pid-session-process');
  if (processIdValues.has(processRecord.ppid)) reasons.push('parent-session-process');
  if (processIdValues.has(processRecord.pgid)) reasons.push('process-group-session-process');
  if (processIdValues.has(processRecord.sid)) reasons.push('session-id-session-process');

  if (processRecord.screenSessionName) {
    const names = new Set([session.screenSessionName, session.sessionName, session.sessionId].filter(Boolean));
    if (names.has(processRecord.screenSessionName)) reasons.push('screen-session');
  }

  if (session.workspace && processRecord.cwd && isPathInside(processRecord.cwd, session.workspace)) {
    reasons.push('cwd-workspace');
  }
  if (session.workspace && args.has(session.workspace)) {
    reasons.push('cmd-workspace');
  }
  if (session.taskUrl && session.taskUrl === processRecord.commandTask) {
    reasons.push('cmd-task-url');
  }

  if (agentKind && session.tool && agentKind === session.tool) reasons.push('agent-tool');
  if (reasons.length === 1 && reasons[0] === 'agent-tool') {
    return { score: 0, reasons: [] };
  }

  const weights = {
    'pid-session-process': 100,
    'parent-session-process': 90,
    'process-group-session-process': 80,
    'session-id-session-process': 80,
    'screen-session': 75,
    'cwd-workspace': 60,
    'cmd-workspace': 50,
    'cmd-task-url': 45,
    'agent-tool': 10,
  };
  const score = reasons.reduce((sum, reason) => sum + (weights[reason] || 1), 0);
  return { score, reasons };
}

function chooseSession(processRecord, sessions, agentKind) {
  const args = new Set(processRecord.argv || processRecord.cmdline.split(/\s+/));
  let best = null;
  let tied = false;
  let competing = false;
  for (const session of sessions) {
    const match = scoreSessionMatch(processRecord, session, agentKind, args);
    if (match.score <= 0) continue;
    if (session.live || !TERMINAL_STATUSES.has(session.status)) competing = true;
    if (best && match.score === best.score) tied = true;
    if (!best || match.score > best.score) {
      tied = false;
      best = { session, score: match.score, reasons: match.reasons };
    }
  }
  return best && { ...best, ambiguous: tied || competing };
}

function isOrphanedAgent(processRecord, match, agentKind, currentPid) {
  const session = match?.session;
  if (!agentKind || !session || processRecord.pid === currentPid) return false;
  const status = String(session.status || '').toLowerCase();
  const terminal = TERMINAL_STATUSES.has(status);
  if (!terminal) return false;
  if (match.ambiguous || session.live || (session.tool && session.tool !== agentKind)) return false;
  if (processRecord.ppid !== 1 || processRecord.pid <= 1 || /^[ZX]/.test(processRecord.state || '')) return false;
  // A recycled PID, shared prompt or work directory on its own is insufficient.
  return match.reasons.includes('cwd-workspace') && match.reasons.some(reason => ['cmd-task-url', 'screen-session', 'pid-session-process'].includes(reason));
}

/**
 * Correlate process records with start-command session/task records.
 *
 * @param {{processes: Array, sessions: Array, currentPid?: number|null}} input
 * @returns {{items: Array, orphans: Array, sessions: Array}}
 */
export function correlateProcesses(input = {}) {
  const sessions = (input.sessions || []).map(normalizeSession).filter(session => session.sessionId || session.taskUrl || session.workspace);
  const currentPid = toPositiveInteger(input.currentPid) || null;
  const targetPids = new Set((input.targetPids || []).map(toPositiveInteger).filter(Boolean));
  const items = [];

  for (const rawProcess of input.processes || []) {
    const processRecord = normalizeProcess(rawProcess);
    if (!processRecord.pid) continue;

    const agentKind = detectAgentKind(processRecord);
    processRecord.commandTask = firstTaskUrl(processRecord.cmdline);
    const match = chooseSession(processRecord, sessions, agentKind);
    const targeted = targetPids.has(processRecord.pid);
    const strongMatch = match?.reasons?.some(reason => !['cwd-workspace', 'cmd-workspace', 'agent-tool'].includes(reason));
    if (!agentKind && !targeted && !strongMatch) continue;

    const session = match?.session || null;
    const orphaned = isOrphanedAgent(processRecord, match, agentKind, currentPid);
    items.push({
      ...processRecord,
      argv: undefined,
      cmdline: redactProcessText(processRecord.cmdline),
      agentKind,
      sessionId: session?.sessionId || null,
      sessionName: session?.sessionName || null,
      screenSessionName: processRecord.screenSessionName || session?.screenSessionName || null,
      sessionStatus: session?.status || null,
      sessionLive: session?.live === true,
      taskUrl: session?.taskUrl || firstTaskUrl(processRecord.cmdline),
      workspace: session?.workspace || processRecord.cwd || null,
      logPath: session?.logPath || null,
      matchReasons: match?.reasons || [],
      orphaned,
    });
  }

  items.sort((a, b) => {
    if (a.orphaned !== b.orphaned) return a.orphaned ? -1 : 1;
    return a.pid - b.pid;
  });

  return {
    items,
    orphans: items.filter(item => item.orphaned),
    sessions,
  };
}

function yesNo(value) {
  return value ? 'yes' : 'no';
}

/**
 * Render a console-safe diagnostic report. All command lines are redacted.
 *
 * @param {{items?: Array, orphans?: Array}} report
 * @returns {string}
 */
export function formatProcessDebugReport(report = {}) {
  const items = report.items || [];
  const orphans = report.orphans || [];
  const lines = ['Process debug report', '====================', `Matched processes: ${items.length}`, `Orphaned terminal-session agents: ${orphans.length}`];

  if (items.length === 0) {
    lines.push('', 'No agent processes were linked to hive-mind tasks.');
    return lines.join('\n');
  }

  for (const item of items) {
    lines.push('');
    lines.push(`PID ${item.pid} ppid=${item.ppid ?? '?'} state=${item.state || '?'} agent=${item.agentKind || 'unknown'} orphan=${yesNo(item.orphaned)}`);
    if (item.sessionId || item.sessionStatus) {
      lines.push(`  session: ${item.sessionId || '(unknown)'} status=${item.sessionStatus || '?'} live=${yesNo(item.sessionLive)}`);
    }
    if (item.taskUrl) lines.push(`  task: ${item.taskUrl}`);
    if (item.workspace) lines.push(`  workspace: ${item.workspace}`);
    if (item.logPath) lines.push(`  log: ${item.logPath}`);
    if (item.matchReasons?.length) lines.push(`  match: ${item.matchReasons.join(', ')}`);
    if (item.cmdline) lines.push(`  cmd: ${redactProcessText(item.cmdline)}`);
  }

  return redactProcessText(lines.join('\n'));
}
