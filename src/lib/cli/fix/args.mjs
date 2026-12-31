import { optionEnd } from '../argument-normalization.mjs';
import { partitionRawCliArgs } from '../option-forwarding.mjs';
import { SOLVE_CLI_OPTION_DEFINITIONS } from '../solve/forwarded-args.mjs';
import { parseCloudUrl } from '../../git-hosting/hosts.mjs';
/**
 * Mode-agnostic `/fix` argument handling (issues #1733 and #2184).
 *
 * `/fix` grew a second mode in issue #2184, so repository parsing, mode
 * selection and the `/solve` handoff moved out of `lib/cli/fix/ci-cd.mjs` and into
 * this module. `lib/cli/fix/ci-cd.mjs` re-exports the names it used to own, so
 * existing importers keep working.
 *
 * Nothing here touches the network or the filesystem.
 */

/** The modes `/fix` supports, in the order they are offered in `--help`. */
export const FIX_MODE_CI_CD = 'ci-cd';
export const FIX_MODE_UPDATE_ALL_DEPENDENCIES = 'update-all-dependencies';

export const FIX_MODE_ALL = 'all';

export const FIX_MODES = Object.freeze([Object.freeze({ mode: FIX_MODE_CI_CD, flag: '--ci-cd', description: 'Generate a CI/CD remediation issue and solve it' }), Object.freeze({ mode: FIX_MODE_UPDATE_ALL_DEPENDENCIES, flag: '--update-all-dependencies', description: 'Generate an "update every dependency in every language" issue and solve it' }), Object.freeze({ mode: FIX_MODE_ALL, flag: '--all', description: 'Repair CI/CD, update dependencies and recheck CI/CD' })]);

/**
 * Parse a `/fix` repository argument into a normalized descriptor.
 * Returns null when the value is not a supported repository URL or GitHub shorthand.
 *
 * Self-contained on purpose: keeping this module free of the heavy
 * `lib/github/index.mjs` import chain lets the pure helpers be unit-tested without
 * network access. Accepts:
 *   - https://gitlab.com/group/subgroup/project or https://bitbucket.org/workspace/project
 *   - https://github.com/owner/repo (with optional .git / trailing slash)
 *   - github.com/owner/repo
 *   - owner/repo shorthand
 * Rejects anything that points deeper than a repository (issues, pulls, …),
 * contains whitespace, or is otherwise malformed.
 */
export function parseFixRepository(value) {
  const candidate = String(value || '')
    .trim()
    .replace(/^[<([{]+/, '')
    .replace(/[>\])}.,;:]+$/, '');
  if (!candidate || /\s/.test(candidate)) return null;

  const cloud = parseCloudUrl(candidate);
  if (cloud) return cloud.valid && cloud.type === 'repo' ? { owner: cloud.owner, repo: cloud.repo, fullName: `${cloud.owner}/${cloud.repo}`, url: cloud.canonical } : null;

  // Normalize away an optional protocol, then require either a github.com host
  // or a bare `owner/repo` shorthand. Any other host is rejected.
  let withoutProtocol = candidate.replace(/^https?:\/\//i, '');
  const hadProtocol = withoutProtocol !== candidate;

  let pathPart;
  if (/^github\.com\//i.test(withoutProtocol)) {
    pathPart = withoutProtocol.replace(/^github\.com\//i, '');
  } else if (!hadProtocol && !withoutProtocol.includes('.com/') && !/[^/]+\.[^/]+\//.test(withoutProtocol)) {
    // Bare shorthand like `owner/repo`.
    pathPart = withoutProtocol;
  } else {
    return null;
  }

  pathPart = pathPart.replace(/\/+$/, '').replace(/\.git$/i, '');

  const segments = pathPart.split('/');
  if (segments.length !== 2 || segments.some(part => /^\.+$/.test(part))) return null;

  const [owner, repo] = segments;
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}`,
  };
}

/**
 * Flags that `/fix` consumes itself and must NOT be forwarded to `/solve`.
 * Boolean flags only — they never take a value.
 *
 * `--update-all-dependencies` is both a `/fix` mode and a `/solve` option. It is
 * listed here because on `/fix` it selects the mode; the mode then re-adds it to
 * the `/solve` argv itself (see `buildSolveArgs`), so the option still reaches
 * `/solve` exactly once.
 */
export const FIX_OWNED_BOOLEAN_FLAGS = Object.freeze([...FIX_MODES.map(mode => mode.flag), '--cd-cd', '--repeat-on-major-minor', '--dry-run', '--no-solve', '--solve', '--no-auto-solve', '--wait-for-ci', '--no-wait-for-ci', '--merge-dependabot-prs', '--no-merge-dependabot-prs', '--help', '-h', '--version']);

/**
 * Flags that `/fix` consumes itself and that take a value, either as
 * `--flag value` or `--flag=value`.
 *
 * `--ci-wait-timeout <minutes>` bounds how long `/fix` waits for the default
 * branch CI/CD to finish before starting `/solve` (issue #3326).
 */
export const FIX_OWNED_VALUE_FLAGS = Object.freeze(['--ci-wait-timeout', '--dependabot-wait-timeout']);

/** Default upper bound for the default-branch CI/CD wait (issue #3326). */
export const FIX_CI_WAIT_DEFAULT_TIMEOUT_MINUTES = 60;

/**
 * Default upper bound for waiting on rebased or recreated Dependabot pull
 * requests and their required checks before the issue is created (issue
 * #4061); `DEPENDABOT_WAIT_TIMEOUT_MS` in minutes. 0 turns the wait off.
 */
export const FIX_DEPENDABOT_WAIT_DEFAULT_TIMEOUT_MINUTES = 30;

// A model, branch or workspace may look exactly like owner/repo. Use the
// forwarded command's option definitions and move only the positional index.
// A bare orchestrator switch is valid before a URL. Its optional endpoint
// cannot itself be a repository.
export function fixRepositoryIndex(args) {
  const definitions = {
    ...SOLVE_CLI_OPTION_DEFINITIONS,
    'use-orchestrator': { type: 'boolean' },
    isolation: { type: 'string' },
    ...Object.fromEntries(FIX_OWNED_VALUE_FLAGS.map(flag => [flag.slice(2), { type: 'number' }])),
  };
  const { positionalIndexes } = partitionRawCliArgs(args.slice(0, optionEnd(args)), definitions);
  const matches = positionalIndexes.filter(i => parseFixRepository(args[i]));
  return matches.length === 1 ? matches[0] : -1;
}

function parseCiWaitTimeoutMinutes(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const minutes = Number(text);
  return Number.isFinite(minutes) ? minutes : null;
}

/**
 * Partition raw CLI args into the options `/fix` consumes and the passthrough
 * args forwarded to `/solve`. Unknown flags (and their values) are preserved in
 * order so that `--tool`, `--model`, `--think`, etc. reach `/solve` untouched.
 *
 * `modes` lists every mode flag that was passed. Selecting two at once is an
 * error the caller reports, because each mode creates its own issue and the two
 * issues want different solve options.
 */
export function partitionFixArgs(rawArgs) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const targetIndex = fixRepositoryIndex(args);
  const result = {
    repository: null,
    repositoryRaw: null,
    ciCd: false,
    updateAllDependencies: false,
    repeatOnMajorMinor: false,
    modes: [],
    mode: null,
    dryRun: false,
    runSolve: true,
    // Issue #3326: create the issue right away, but start /solve only after
    // the default branch CI/CD has finished.
    waitForCi: true,
    ciWaitTimeoutMinutes: FIX_CI_WAIT_DEFAULT_TIMEOUT_MINUTES,
    // Issue #3413: `--update-all-dependencies` first merges every open
    // Dependabot pull request, without waiting for its CI/CD.
    mergeDependabotPrs: true,
    // Issue #4061: how long to wait for Dependabot rebases and required checks.
    dependabotWaitTimeoutMinutes: FIX_DEPENDABOT_WAIT_DEFAULT_TIMEOUT_MINUTES,
    errors: [],
    help: false,
    version: false,
    passthrough: [],
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const selected = FIX_MODES.find(entry => entry.flag === (arg === '--cd-cd' ? '--ci-cd' : arg));
    if (selected) {
      if (selected.mode === FIX_MODE_CI_CD) result.ciCd = true;
      if (selected.mode === FIX_MODE_UPDATE_ALL_DEPENDENCIES) result.updateAllDependencies = true;
      if (!result.modes.includes(selected.mode)) result.modes.push(selected.mode);
      continue;
    }
    if (arg === '--repeat-on-major-minor') {
      result.repeatOnMajorMinor = true;
      continue;
    }
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--no-solve' || arg === '--no-auto-solve') {
      result.runSolve = false;
      continue;
    }
    if (arg === '--solve') {
      result.runSolve = true;
      continue;
    }
    if (arg === '--wait-for-ci') {
      result.waitForCi = true;
      continue;
    }
    if (arg === '--no-wait-for-ci') {
      result.waitForCi = false;
      continue;
    }
    if (arg === '--merge-dependabot-prs') {
      result.mergeDependabotPrs = true;
      continue;
    }
    if (arg === '--no-merge-dependabot-prs') {
      result.mergeDependabotPrs = false;
      continue;
    }
    if (arg === '--ci-wait-timeout' || arg.startsWith('--ci-wait-timeout=')) {
      const inline = arg.includes('=');
      const value = inline ? arg.slice(arg.indexOf('=') + 1) : args[index + 1];
      if (!inline && value !== undefined) index += 1;
      const minutes = parseCiWaitTimeoutMinutes(value);
      if (minutes === null) {
        result.errors.push(`--ci-wait-timeout expects a number of minutes, got ${value === undefined ? 'nothing' : `"${value}"`}`);
      } else {
        result.ciWaitTimeoutMinutes = minutes;
      }
      continue;
    }
    if (arg === '--dependabot-wait-timeout' || arg.startsWith('--dependabot-wait-timeout=')) {
      const inline = arg.includes('=');
      const value = inline ? arg.slice(arg.indexOf('=') + 1) : args[index + 1];
      if (!inline && value !== undefined) index += 1;
      const minutes = parseCiWaitTimeoutMinutes(value);
      if (minutes === null) {
        result.errors.push(`--dependabot-wait-timeout expects a number of minutes, got ${value === undefined ? 'nothing' : `"${value}"`}`);
      } else {
        result.dependabotWaitTimeoutMinutes = minutes;
      }
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (arg === '--version') {
      result.version = true;
      continue;
    }
    if (index === targetIndex) {
      const repository = parseFixRepository(arg);
      if (repository) {
        result.repository = repository;
        result.repositoryRaw = arg;
        continue;
      }
    }
    result.passthrough.push(arg);
  }

  result.mode = result.modes.length === 1 ? result.modes[0] : null;
  if (result.repeatOnMajorMinor && result.mode !== FIX_MODE_ALL) result.errors.push('--repeat-on-major-minor requires --all');
  return result;
}

/**
 * The options `/fix --ci-cd` always turns on when handing the issue to `/solve`
 * (issue #1733: "do similar to what `/solve --development-log --deep-analysis
 * --auto-merge`"). `--development-log` replaces the superseded case-study
 * workflow, while `--deep-analysis` re-injects the prompt paragraphs
 * `buildCiCdIssueBody` conditionally omits from the issue text.
 */
export const FIX_SOLVE_OPTIONS = Object.freeze(['--development-log', '--deep-analysis', '--auto-merge']);

/**
 * The same three options plus `--update-all-dependencies`, so the solving agent
 * receives the dependency-update sub-prompt on top of the generated issue text
 * (issue #2184).
 */
export const FIX_UPDATE_DEPENDENCIES_SOLVE_OPTIONS = Object.freeze([...FIX_SOLVE_OPTIONS, '--update-all-dependencies']);

/** The `/solve` options each `/fix` mode turns on. */
export function solveOptionsForMode(mode) {
  return mode === FIX_MODE_UPDATE_ALL_DEPENDENCIES ? FIX_UPDATE_DEPENDENCIES_SOLVE_OPTIONS : FIX_SOLVE_OPTIONS;
}

/**
 * Build the argv passed to `solve.mjs`: the created issue URL, the options
 * `/fix` always enables for the selected mode, and every forwarded option. An
 * option the caller already passed through is not duplicated.
 */
export function buildSolveArgs({ issueUrl, passthrough = [], mode = FIX_MODE_CI_CD }) {
  const args = [issueUrl];
  for (const option of solveOptionsForMode(mode)) {
    if (!passthrough.includes(option)) {
      args.push(option);
    }
  }
  args.push(...passthrough);
  return args;
}
