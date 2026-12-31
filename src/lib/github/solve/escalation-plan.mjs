/**
 * Escalate-mode module for solve.mjs
 *
 * [EXPERIMENTAL] `--escalate` makes the solver try to solve a task fast and
 * cheap first (with a lower-tier model), and only escalate to a more capable
 * (and more expensive) model when the cheaper model did not finish the job.
 *
 * The intuition (from issue #1885): small models often get *most* of the work
 * right, but not quite right. By iterating cheaply first, the more expensive
 * models spend their budget reading and refining an existing draft rather than
 * writing everything from scratch.
 *
 * Model ladders, from the smaller model to the larger model:
 *
 *     Claude: haiku → sonnet → opus → fable
 *     Antigravity: flash → neon
 *
 * Options:
 *   --escalate [lower-upper]   Enable escalate mode. Bare flag means the default
 *                              range `sonnet-fable`. `sonnet-opus` sets the lower
 *                              and upper bound (delimiter is `-`). A single name
 *                              (e.g. `opus`) means just that one tier.
 *   --escalate-from <model>    Shortcut for `--escalate <model>-fable` (escalate
 *                              from <model> up to the top of the ladder).
 *   --escalate-steps <n>       How many working sessions to keep each tier before
 *                              escalating to the next one (default: 1). For
 *                              example `2` keeps the lower tier for two working
 *                              sessions, then the next tier for two, and so on.
 *
 * The pure parsing/planning helpers in this module are network-free so they can
 * be unit-tested in isolation. The `runEscalation` orchestrator restarts the AI
 * tool with the escalated model, reusing the same deferred-work detection that
 * powers `--keep-working-until-all-requirements-are-fully-done` (issue #1883) as
 * the "did the cheaper model finish?" signal.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1885
 */

// ───────────────────────────── Pure helpers ──────────────────────────────────
// Everything above the `runEscalation` orchestrator is pure (no I/O, no network)
// so it can be imported and unit-tested without side effects.

/**
 * Ordered Claude model ladder used by escalate mode, cheapest → most capable.
 * These are the short canonical tier names; aliases (e.g. `opus-4-8`,
 * `claude-fable-5`) are normalized to these by {@link canonicalTier}.
 */
export const MODEL_ESCALATION_ORDER = ['haiku', 'sonnet', 'opus', 'fable'];

/** Default lower bound when `--escalate` is given without an explicit range. */
export const DEFAULT_ESCALATE_LOWER = 'sonnet';

/** Default upper bound (top of the ladder). */
export const DEFAULT_ESCALATE_UPPER = 'fable';

/** Default range used when `--escalate` is given as a bare flag. */
export const DEFAULT_ESCALATE_RANGE = `${DEFAULT_ESCALATE_LOWER}-${DEFAULT_ESCALATE_UPPER}`;

const ANTIGRAVITY_ESCALATION_MODELS = { flash: 'gemini-3.8-flash-medium', neon: 'gemini-4-neon-high' };
const getEscalationOrder = tool => (tool === 'antigravity' ? Object.keys(ANTIGRAVITY_ESCALATION_MODELS) : MODEL_ESCALATION_ORDER);
export const getDefaultEscalationRange = tool => (tool === 'antigravity' ? getEscalationOrder(tool).join('-') : DEFAULT_ESCALATE_RANGE);
export const supportsModelEscalation = (tool = 'claude') => ['claude', 'antigravity'].includes(tool);

/** Default number of working sessions to keep each tier before escalating. */
export const DEFAULT_ESCALATE_STEPS = 1;

/**
 * Mapping of known model aliases → canonical tier name. Lets users pass either
 * the short tier name (`opus`) or a more specific alias (`opus-4-8`,
 * `claude-opus-4-8`) wherever a single model is accepted (e.g. --escalate-from).
 */
const TIER_ALIASES = {
  haiku: 'haiku',
  'haiku-5-5': 'haiku',
  'claude-haiku-5-5': 'haiku',
  'haiku-4-5': 'haiku',
  'claude-haiku-4-5': 'haiku',
  'claude-haiku-4-5-20251001': 'haiku',
  sonnet: 'sonnet',
  'sonnet-5-6': 'sonnet',
  'sonnet-5-5': 'sonnet',
  'sonnet-5': 'sonnet',
  'sonnet-4-6': 'sonnet',
  'sonnet-4-5': 'sonnet',
  'claude-sonnet-5-6': 'sonnet',
  'claude-sonnet-5-5': 'sonnet',
  'claude-sonnet-5': 'sonnet',
  'claude-sonnet-4-6': 'sonnet',
  'claude-sonnet-4-5': 'sonnet',
  opus: 'opus',
  'opus-5-6': 'opus',
  'opus-5-5': 'opus',
  'opus-5': 'opus',
  'opus-4-8': 'opus',
  'opus-4-7': 'opus',
  'opus-4-6': 'opus',
  'opus-4-5': 'opus',
  'claude-opus-5-6': 'opus',
  'claude-opus-5-5': 'opus',
  'claude-opus-5': 'opus',
  'claude-opus-4-8': 'opus',
  'claude-opus-4-7': 'opus',
  fable: 'fable',
  'fable-5': 'fable',
  'claude-fable-5': 'fable',
  // Fable 5.1 is the same escalation tier as Fable 5 (Issue #2202).
  'fable-5-1': 'fable',
  'claude-fable-5-1': 'fable',
  'fable-5-2': 'fable',
  'claude-fable-5-2': 'fable',
};

/**
 * Normalize a model name/alias to its canonical escalate-ladder tier.
 * @param {string} name
 * @returns {string|null} canonical tier name, or null if not a known tier.
 */
export const canonicalTier = name => {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return TIER_ALIASES[key] || null;
};

/**
 * Parse a `--escalate` range value into { from, to } canonical tier names.
 *
 * Accepted forms:
 *   - true / '' / undefined  → the default range (`sonnet-fable`)
 *   - `sonnet`               → { from: 'sonnet', to: 'sonnet' }
 *   - `sonnet-fable`         → { from: 'sonnet', to: 'fable' }
 *
 * The delimiter is `-`. Only the short ladder names (haiku|sonnet|opus|fable)
 * are accepted inside a range to avoid ambiguity with dashed aliases such as
 * `opus-4-8` (use --escalate-from for those).
 *
 * @param {string|boolean|undefined} value
 * @returns {{ from: string, to: string }}
 * @throws {Error} on an unparseable / invalid range.
 */
export const parseEscalateRange = (value, tool) => {
  const defaultRange = getDefaultEscalationRange(tool);
  let raw = value;
  if (raw === true || raw === undefined || raw === null) {
    raw = defaultRange;
  }
  if (typeof raw !== 'string') {
    throw new Error(`Invalid --escalate value: ${JSON.stringify(value)}. Expected a model range like "${defaultRange}".`);
  }
  const trimmed = raw.trim().toLowerCase();
  const parts = (trimmed || defaultRange).split('-');

  const order = getEscalationOrder(tool);
  const requireLadderName = part => {
    if (!order.includes(part)) {
      throw new Error(`Invalid --escalate model "${part}". Expected one of: ${order.join(', ')} (range form: "${defaultRange}").`);
    }
    return part;
  };

  let from;
  let to;
  if (parts.length === 1) {
    from = requireLadderName(parts[0]);
    to = from;
  } else if (parts.length === 2) {
    from = requireLadderName(parts[0]);
    to = requireLadderName(parts[1]);
  } else {
    throw new Error(`Invalid --escalate range "${trimmed}". Expected "<lower>-<upper>" with short model names (e.g. "${defaultRange}").`);
  }

  if (order.indexOf(from) > order.indexOf(to)) {
    throw new Error(`Invalid --escalate range "${trimmed}": lower bound "${from}" is more capable than upper bound "${to}". Order is ${order.join(' < ')}.`);
  }

  return { from, to };
};

/**
 * Parse a `--escalate-from` value into { from, to } where `to` is the top of
 * the ladder. Accepts canonical names and aliases (e.g. `opus-4-8`).
 * @param {string} value
 * @returns {{ from: string, to: string }}
 * @throws {Error} on an invalid model name.
 */
export const parseEscalateFrom = (value, tool) => {
  const order = getEscalationOrder(tool);
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const from = tool === 'antigravity' ? order.find(tier => name === tier || name === ANTIGRAVITY_ESCALATION_MODELS[tier]) : canonicalTier(value);
  if (!from) {
    throw new Error(`Invalid --escalate-from model ${JSON.stringify(value)}. Expected one of: ${order.join(', ')}.`);
  }
  return { from, to: order.at(-1) };
};

/**
 * Normalize the `--escalate-steps` value into a positive integer (default 1).
 * @param {string|number|undefined} value
 * @returns {number}
 * @throws {Error} on a non-positive / non-numeric value.
 */
export const normalizeEscalateSteps = value => {
  if (value === undefined || value === null || value === true || value === '') {
    return DEFAULT_ESCALATE_STEPS;
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid --escalate-steps value: ${JSON.stringify(value)}. Expected a positive integer (>= 1).`);
  }
  return n;
};

/**
 * Build the ordered list of models (the "escalation plan"), where each tier
 * between `from` and `to` (inclusive) is repeated `steps` times.
 *
 * Example: { from: 'sonnet', to: 'fable', steps: 2 } →
 *   ['sonnet', 'sonnet', 'opus', 'opus', 'fable', 'fable']
 *
 * @param {{ from: string, to: string, steps?: number }} params
 * @returns {string[]}
 */
export const buildEscalationPlan = ({ from, to, steps = DEFAULT_ESCALATE_STEPS, tool }) => {
  const order = getEscalationOrder(tool);
  const fromIdx = order.indexOf(from);
  const toIdx = order.indexOf(to);
  if (fromIdx === -1 || toIdx === -1 || fromIdx > toIdx) {
    throw new Error(`Invalid escalation bounds: from="${from}", to="${to}".`);
  }
  const tiers = order.slice(fromIdx, toIdx + 1);
  const plan = [];
  for (const tier of tiers) {
    const model = tool === 'antigravity' ? ANTIGRAVITY_ESCALATION_MODELS[tier] : tier;
    for (let i = 0; i < steps; i++) {
      plan.push(model);
    }
  }
  return plan;
};

/**
 * Resolve the model to use for a given 0-based working-session index. Indexes
 * past the end of the plan clamp to the last (most capable) model so the loop
 * never reaches outside the ladder.
 * @param {string[]} plan
 * @param {number} sessionIndex
 * @returns {string}
 */
export const resolveEscalationModel = (plan, sessionIndex) => {
  if (!Array.isArray(plan) || plan.length === 0) return undefined;
  const idx = Math.max(0, Math.min(sessionIndex, plan.length - 1));
  return plan[idx];
};

/**
 * Whether escalate mode is enabled given parsed argv.
 * @param {object} argv
 * @returns {boolean}
 */
export const isEscalateEnabled = argv => {
  if (!argv) return false;
  return Boolean(argv.escalate) || Boolean(argv.escalateFrom);
};

/**
 * Resolve the full escalation configuration from argv. Returns null when the
 * feature is disabled.
 *
 * `--escalate-from` takes precedence over `--escalate` when both are given.
 *
 * @param {object} argv
 * @returns {{ enabled: boolean, from: string, to: string, steps: number, plan: string[] }|null}
 */
export const resolveEscalationConfig = argv => {
  if (!isEscalateEnabled(argv)) return null;
  const { tool } = argv;
  const { from, to } = argv.escalateFrom ? parseEscalateFrom(argv.escalateFrom, tool) : parseEscalateRange(argv.escalate, tool);
  const steps = normalizeEscalateSteps(argv.escalateSteps);
  const plan = buildEscalationPlan({ from, to, steps, tool });
  return { enabled: true, from, to, steps, plan };
};

/**
 * Human-readable one-line description of an escalation plan, collapsing
 * consecutive repeats into "model×N".
 * @param {string[]} plan
 * @returns {string}
 */
export const formatEscalationPlan = plan => {
  if (!Array.isArray(plan) || plan.length === 0) return '(empty)';
  const groups = [];
  for (const model of plan) {
    const last = groups[groups.length - 1];
    if (last && last.model === model) {
      last.count++;
    } else {
      groups.push({ model, count: 1 });
    }
  }
  return groups.map(({ model, count }) => (count > 1 ? `${model}×${count}` : model)).join(' → ');
};
