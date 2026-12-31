/**
 * Would this pull request start CI? A YAML-aware reading of
 * `.github/workflows/*.{yml,yaml}` `on:` sections.
 *
 * The workflow files are parsed with the `yaml` package, so comments,
 * quoting, flow and block style are handled the way GitHub handles them
 * (a commented-out `# pull_request:` line is not a trigger). Matching follows
 * https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
 * and the filter-pattern rules in ./filter-pattern.mjs:
 *
 *  - `pull_request` / `pull_request_target`: `branches` / `branches-ignore`
 *    match the base branch; `types` (default opened, synchronize, reopened)
 *    must include an activity a push to the pull request produces; `paths` /
 *    `paths-ignore` match the changed files. Fork pull requests trigger both
 *    (a fork `pull_request` run may then wait for an approval).
 *  - `push`: only for a same-repository pull request (a fork branch is pushed
 *    to the fork, not to this repository); `branches` / `branches-ignore`
 *    match the head branch; a `push` with only `tags` / `tags-ignore` never
 *    runs for a branch push.
 *  - Out-of-band events (`workflow_dispatch`, `schedule`,
 *    `repository_dispatch`, `workflow_run`) and `workflow_call` never run for
 *    a pull request by themselves.
 *
 * Limitations, on the safe side: job-level `if:` conditions are not evaluated
 * (a workflow whose every job is skipped still counts as triggered), and when
 * the changed-file list is unknown or truncated the path filters are assumed
 * to match. A file that cannot be parsed counts as triggered.
 */

import { parse as parseYaml } from 'yaml';
import { pathFiltersAllow, refFiltersAllow } from './filter-pattern.mjs';

/** Events that run on a pull request push. */
export const PULL_REQUEST_EVENTS = Object.freeze(['pull_request', 'pull_request_target']);
/** Activity types a push to (or the opening of) a pull request produces. */
export const PUSH_ACTIVITY_TYPES = Object.freeze(['opened', 'synchronize', 'reopened']);
/** Events that never run because of a pull request. */
export const NON_PR_EVENTS = Object.freeze(['workflow_dispatch', 'schedule', 'repository_dispatch', 'workflow_run', 'workflow_call', 'merge_group']);

const asList = value => (value == null ? null : Array.isArray(value) ? value.map(String) : [String(value)]);

/**
 * Normalize the `on:` value of a workflow to `{ event: config }`.
 *
 * @param {unknown} on - `on:` as parsed (string, list or map)
 * @returns {Record<string, Object>}
 */
export const normalizeWorkflowEvents = on => {
  if (typeof on === 'string') return { [on]: {} };
  if (Array.isArray(on)) return Object.fromEntries(on.filter(event => typeof event === 'string').map(event => [event, {}]));
  if (on && typeof on === 'object') return Object.fromEntries(Object.entries(on).map(([event, config]) => [event, config && typeof config === 'object' && !Array.isArray(config) ? config : {}]));
  return {};
};

/**
 * Parse one workflow file.
 *
 * @param {string} text - YAML source
 * @returns {{ ok: boolean, name: string|null, events: Record<string, Object>, error?: string }}
 */
export const parseWorkflowTriggers = text => {
  let doc;
  try {
    doc = parseYaml(String(text ?? ''));
  } catch {
    return { ok: false, name: null, events: {}, error: 'invalid workflow YAML' };
  }
  if (!doc || typeof doc !== 'object') return { ok: false, name: null, events: {}, error: 'not a YAML mapping' };
  // YAML 1.2 keeps `on` a string key; a YAML 1.1 reader would turn it into `true`.
  const on = Object.prototype.hasOwnProperty.call(doc, 'on') ? doc.on : doc.true;
  const events = normalizeWorkflowEvents(on);
  const invalid = { ok: false, name: null, events: {}, error: 'invalid workflow events or filters' };
  const validName = name => typeof name === 'string' && name.trim();
  if (!Object.keys(events).length || (Array.isArray(on) && !on.every(validName))) return invalid;
  for (const event of Object.keys(events)) {
    if (!validName(event)) return invalid;
    if (![...PULL_REQUEST_EVENTS, 'push'].includes(event)) continue;
    const config = typeof on === 'object' && !Array.isArray(on) ? on[event] : null;
    if (config == null) continue;
    if (typeof config !== 'object' || Array.isArray(config)) return invalid;
    for (const key of ['branches', 'branches-ignore', 'paths', 'paths-ignore', 'tags', 'tags-ignore', 'types']) {
      if (!Object.hasOwn(config, key)) continue;
      const values = Array.isArray(config[key]) ? config[key] : [config[key]];
      if (!values.length || !values.every(validName) || Object.hasOwn(config, key + '-ignore')) return invalid;
    }
  }
  return { ok: true, name: typeof doc.name === 'string' ? doc.name : null, events };
};

/**
 * The event names that make a workflow a "PR/push" workflow at all, in the
 * shape the older regex scan returned (`pull_request`, `push`).
 */
export const prTriggerKinds = events => {
  const kinds = [];
  if (PULL_REQUEST_EVENTS.some(event => event in events)) kinds.push('pull_request');
  if ('push' in events) kinds.push('push');
  return kinds;
};

const pathsAllow = (config, changedFiles) => {
  const paths = asList(config.paths);
  const pathsIgnore = asList(config['paths-ignore']);
  if (paths == null && pathsIgnore == null) return { allowed: true };
  if (!Array.isArray(changedFiles)) return { allowed: true, assumed: 'changed files unknown, path filters assumed to match' };
  const allowed = pathFiltersAllow(changedFiles, { paths, pathsIgnore });
  return { allowed, reason: allowed ? null : paths != null ? 'no changed file matches `paths`' : 'every changed file matches `paths-ignore`' };
};

/**
 * Does one event of a workflow run for the pull request?
 *
 * @param {string} event
 * @param {Object} config - the event's filters
 * @param {Object} pr - { baseRef, headRef, isFork, changedFiles }
 * @returns {{ triggers: boolean, reason: string|null, assumed?: string }}
 */
export const eventTriggersForPullRequest = (event, config = {}, pr = {}) => {
  if (PULL_REQUEST_EVENTS.includes(event)) {
    const types = asList(config.types);
    if (types && !types.some(type => PUSH_ACTIVITY_TYPES.includes(type))) return { triggers: false, reason: `${event} types (${types.join(', ')}) do not include ${PUSH_ACTIVITY_TYPES.join('/')}` };
    if (pr.baseRef && !refFiltersAllow(pr.baseRef, { include: asList(config.branches), ignore: asList(config['branches-ignore']) })) return { triggers: false, reason: `${event} branch filters exclude the base branch ${pr.baseRef}` };
    const paths = pathsAllow(config, pr.changedFiles);
    return paths.allowed ? { triggers: true, reason: null, ...(paths.assumed ? { assumed: paths.assumed } : {}) } : { triggers: false, reason: `${event}: ${paths.reason}` };
  }
  if (event === 'push') {
    if (pr.isFork) return { triggers: false, reason: 'push runs in the fork, not in this repository' };
    const branches = asList(config.branches);
    const branchesIgnore = asList(config['branches-ignore']);
    const tagsOnly = branches == null && branchesIgnore == null && (config.tags != null || config['tags-ignore'] != null);
    if (tagsOnly) return { triggers: false, reason: 'push only runs for tags' };
    if (pr.headRef && !refFiltersAllow(pr.headRef, { include: branches, ignore: branchesIgnore })) return { triggers: false, reason: `push branch filters exclude the head branch ${pr.headRef}` };
    const paths = pathsAllow(config, pr.changedFiles);
    return paths.allowed ? { triggers: true, reason: null, ...(paths.assumed ? { assumed: paths.assumed } : {}) } : { triggers: false, reason: `push: ${paths.reason}` };
  }
  return { triggers: false, reason: NON_PR_EVENTS.includes(event) ? `${event} does not run for a pull request` : `${event} is not a pull request event` };
};

/**
 * Would one workflow run for the pull request?
 *
 * @param {{ ok: boolean, events: Object, error?: string }} parsed - parseWorkflowTriggers result
 * @param {Object} pr - { baseRef, headRef, isFork, changedFiles }
 * @returns {{ wouldTrigger: boolean, events: string[], reasons: string[], assumed: string[] }}
 */
export const workflowTriggersForPullRequest = (parsed, pr = {}) => {
  if (!parsed?.ok) return { wouldTrigger: true, events: [], reasons: [], assumed: [`workflow could not be parsed (${parsed?.error || 'unknown error'})`] };
  const events = [];
  const reasons = [];
  const assumed = [];
  for (const [event, config] of Object.entries(parsed.events || {})) {
    const result = eventTriggersForPullRequest(event, config, pr);
    if (result.triggers) events.push(event);
    else if (result.reason) reasons.push(result.reason);
    if (result.assumed) assumed.push(result.assumed);
  }
  return { wouldTrigger: events.length > 0, events, reasons, assumed };
};

/**
 * Analyze every workflow file for one pull request.
 *
 * @param {Array<{ name: string, path?: string, content: string }>} files
 * @param {Object} pr - { baseRef, headRef, isFork, changedFiles }
 * @returns {{ wouldTrigger: boolean, workflows: Array<{ name, path, wouldTrigger, events, reasons, assumed, kinds }> }}
 */
export const analyzeWorkflowFiles = (files = [], pr = {}) => {
  const workflows = (files || []).map(file => {
    const parsed = parseWorkflowTriggers(file.content);
    return { name: file.name, path: file.path || null, kinds: prTriggerKinds(parsed.events), ...workflowTriggersForPullRequest(parsed, pr) };
  });
  return { wouldTrigger: workflows.some(workflow => workflow.wouldTrigger), workflows };
};

export default { PULL_REQUEST_EVENTS, PUSH_ACTIVITY_TYPES, NON_PR_EVENTS, normalizeWorkflowEvents, parseWorkflowTriggers, prTriggerKinds, eventTriggersForPullRequest, workflowTriggersForPullRequest, analyzeWorkflowFiles };
