import { promptText } from '../../prompts/prompt-text.mjs';
import { parseGitHubUrl } from '../index.mjs';

import { TASK_SPLIT_MARKER_START, TASK_SPLIT_MARKER_END } from './split-section.mjs';
export { TASK_SPLIT_MARKER_START, TASK_SPLIT_MARKER_END, parseParentSplitSection } from './split-section.mjs';
export const GITHUB_SUB_ISSUES_API_VERSION = '2026-03-10';

export function parseTaskIssueUrl(url) {
  const parsed = parseGitHubUrl(url);
  if (!parsed.valid) {
    return parsed;
  }
  if (parsed.type !== 'issue') {
    const reason = parsed.type === 'pull' ? 'The task command accepts GitHub issues, not pull requests' : 'The task command requires a specific GitHub issue URL';
    return {
      valid: false,
      error: reason + (parsed.inputHint ? `\n\n${parsed.inputHint}` : '') + (parsed.suggestion ? `\n\nDid you mean ${parsed.suggestion}?` : ''),
      reason,
      parsed,
    };
  }
  return parsed;
}

export function buildTaskSplitSystemPrompt() {
  return [promptText('prompt.system.templates.task-split.buildTaskSplitSystemPrompt.text1'), promptText('prompt.system.templates.task-split.buildTaskSplitSystemPrompt.text2'), promptText('prompt.system.templates.task-split.buildTaskSplitSystemPrompt.text3'), promptText('prompt.system.templates.task-split.buildTaskSplitSystemPrompt.text4')].join('\n');
}

export function buildTaskSplitPrompt({ issue, splitCount }) {
  return promptText('prompt.templates.task-split.buildTaskSplitPrompt.text5', { splitCount: String(splitCount), value2: String(issue.owner), value3: String(issue.repo), value4: String(issue.number), value5: String(issue.url), value6: String(issue.title), value7: String(issue.body || '(empty)') });
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractFencedBlocks(text) {
  const blocks = [];
  const regex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    blocks.push(match[1].trim());
  }
  return blocks;
}

function findBalancedJsonCandidates(text) {
  const candidates = [];
  const stack = [];
  let start = -1;
  let inString = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      if (stack.length === 0) start = i;
      stack.push(char);
    } else if ((char === '}' || char === ']') && stack.length > 0) {
      const open = stack.pop();
      if ((open === '{' && char !== '}') || (open === '[' && char !== ']')) {
        stack.length = 0;
        start = -1;
        continue;
      }
      if (stack.length === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return candidates;
}

function* collectStringValues(root) {
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === 'string') yield value;
    else if (value && typeof value === 'object') {
      const children = Array.isArray(value) ? value : Object.values(value);
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
    }
  }
}

export function extractTaskSplitJson(output) {
  const candidates = [output.trim(), ...extractFencedBlocks(output), ...findBalancedJsonCandidates(output)];

  for (const candidate of candidates) {
    const parsed = tryParseJson(candidate);
    if (parsed && (Array.isArray(parsed) || Array.isArray(parsed.tasks))) return parsed;
  }

  for (const line of output.split('\n')) {
    const parsedLine = tryParseJson(line.trim());
    if (!parsedLine) continue;
    for (const value of collectStringValues(parsedLine)) {
      for (const candidate of [value, ...extractFencedBlocks(value), ...findBalancedJsonCandidates(value)]) {
        const parsed = tryParseJson(candidate.trim());
        if (parsed && (Array.isArray(parsed) || Array.isArray(parsed.tasks))) return parsed;
      }
    }
  }

  throw new Error('AI output did not contain valid task split JSON');
}

export function normalizeSplitTasks(parsed, splitCount, { strict = false } = {}) {
  const tasks = Array.isArray(parsed) ? parsed : parsed?.tasks;
  if (!Array.isArray(tasks)) {
    throw new Error('Split JSON must contain a tasks array');
  }
  if (tasks.length !== splitCount) {
    throw new Error(`Expected exactly ${splitCount} split tasks, received ${tasks.length}`);
  }

  const normalized = tasks.map((task, index) => {
    const title = task?.title;
    const body = task?.body ?? task?.description;
    if (typeof title !== 'string' || !title.trim()) throw new Error(`Split task ${index + 1} is missing a title`);
    if (typeof body !== 'string' || !body.trim()) throw new Error(`Split task ${index + 1} is missing a body`);
    if (/[\r\n\u2028\u2029]/.test(title.trim()) || /<!-- hive-mind-task-split:|^Split from:/m.test(title + '\n' + body)) throw new Error('Invalid split task section or title');

    const dependencies = new Set();
    if (strict && task.dependencies !== undefined && !Array.isArray(task.dependencies)) throw new Error('Invalid split dependencies');
    for (const edge of Array.isArray(task.dependencies) ? task.dependencies : []) {
      const number = typeof edge === 'string' && /^[1-9]\d*$/.test(edge) ? Number(edge) : edge;
      if (Number.isSafeInteger(number) && number >= 1 && number <= splitCount && number !== index + 1) dependencies.add(number);
      else if (strict) throw new Error('Invalid split dependency on task ' + (index + 1));
    }

    return { title: title.trim().slice(0, 256), body: body.trim(), dependencies: [...dependencies] };
  });
  if (strict) checkDependencies(normalized);
  return normalized;
}

// Work from independent tasks outwards. A cycle leaves some tasks blocked.
function checkDependencies(tasks) {
  const waiting = tasks.map(task => task.dependencies.length);
  const next = tasks.map(() => []);
  const ready = [];
  tasks.forEach((task, index) => {
    if (!waiting[index]) ready.push(index);
    for (const number of task.dependencies) next[number - 1].push(index);
  });
  for (const index of ready) {
    for (const dependent of next[index]) if (--waiting[dependent] === 0) ready.push(dependent);
  }
  if (ready.length !== tasks.length) throw new Error('Cyclic split dependencies');
}

export function formatChildIssueBody({ parentIssue, task, index, splitCount }) {
  const dependencyText = task.dependencies.length > 0 ? task.dependencies.map(number => `Task ${number}`).join(', ') : 'None';
  return `${task.body}

---

Split from: ${parentIssue.url}
Parent issue: #${parentIssue.number}
Split task: ${index + 1} of ${splitCount}
Dependencies: ${dependencyText}`;
}

export function formatParentSplitSection({ childIssues }) {
  const lines = [TASK_SPLIT_MARKER_START, '## Split Tasks', '', ...childIssues.map((issue, index) => `- [ ] #${issue.number} ${issue.title || `Split task ${index + 1}`}`), TASK_SPLIT_MARKER_END];
  return lines.join('\n');
}

export function appendOrReplaceParentSplitSection(body, childIssues) {
  const section = formatParentSplitSection({ childIssues });
  const currentBody = body || '';
  const start = currentBody.indexOf(TASK_SPLIT_MARKER_START);
  const end = currentBody.indexOf(TASK_SPLIT_MARKER_END);

  if (start >= 0 && end > start) {
    return `${currentBody.slice(0, start).trimEnd()}\n\n${section}\n\n${currentBody.slice(end + TASK_SPLIT_MARKER_END.length).trimStart()}`.trim();
  }

  return `${currentBody.trimEnd()}\n\n${section}`.trim();
}

export function parseCreatedIssueUrl(url) {
  const parsed = parseGitHubUrl(url);
  if (!parsed.valid || parsed.type !== 'issue') {
    throw new Error(`Could not parse created issue URL: ${url}`);
  }
  return parsed;
}

export function buildIssueRestIdApiArgs(issue) {
  return ['api', `repos/${issue.owner}/${issue.repo}/issues/${issue.number}`, '--jq', '.id'];
}

/**
 * Build the `gh api` arguments that attach an issue as a sub-issue.
 *
 * Issue #2306: GitHub allows one parent per sub-issue and answers a second
 * attachment with HTTP 422 "Sub issue may only have one parent". The documented
 * `replace_parent` body parameter moves the sub-issue to the new parent instead
 * (https://docs.github.com/en/rest/issues/sub-issues#add-sub-issue). `-F` sends
 * it as a JSON boolean. `sub_issue_id` stays the last argument.
 *
 * @param {object} params
 * @param {{owner: string, repo: string, number: number}} params.parentIssue
 * @param {number|string} params.subIssueId - REST database id of the sub-issue
 * @param {boolean} [params.replaceParent=false]
 * @returns {string[]}
 */
export function buildAddSubIssueApiArgs({ parentIssue, subIssueId, replaceParent = false }) {
  const numericId = Number(subIssueId);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new Error(`Invalid sub-issue REST id: ${subIssueId}`);
  }

  const replaceParentArgs = replaceParent ? ['-F', 'replace_parent=true'] : [];
  return ['api', '-X', 'POST', `repos/${parentIssue.owner}/${parentIssue.repo}/issues/${parentIssue.number}/sub_issues`, '-H', 'Accept: application/vnd.github+json', '-H', `X-GitHub-Api-Version: ${GITHUB_SUB_ISSUES_API_VERSION}`, ...replaceParentArgs, '-F', `sub_issue_id=${numericId}`];
}

/**
 * Build the `gh api` arguments that read the current parent of an issue
 * (https://docs.github.com/en/rest/issues/sub-issues#get-parent-issue).
 *
 * @param {{owner: string, repo: string, number: number}} issue
 * @returns {string[]}
 */
export function buildParentIssueApiArgs(issue) {
  return ['api', `repos/${issue.owner}/${issue.repo}/issues/${issue.number}/parent`, '-H', 'Accept: application/vnd.github+json', '-H', `X-GitHub-Api-Version: ${GITHUB_SUB_ISSUES_API_VERSION}`];
}

/**
 * Build the `gh api` arguments that list the sub-issues of an issue, every page
 * in one JSON array of pages
 * (https://docs.github.com/en/rest/issues/sub-issues#list-sub-issues).
 *
 * Issue #3684: a repeated run attaches only the issues that are not attached yet.
 *
 * @param {{owner: string, repo: string, number: number}} issue
 * @returns {string[]}
 */
export function buildListSubIssuesApiArgs(issue) {
  return ['api', `repos/${issue.owner}/${issue.repo}/issues/${issue.number}/sub_issues?per_page=100`, '--paginate', '--slurp', '-H', 'Accept: application/vnd.github+json', '-H', `X-GitHub-Api-Version: ${GITHUB_SUB_ISSUES_API_VERSION}`];
}
