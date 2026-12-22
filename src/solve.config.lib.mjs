import { endpointOption, normalizeRouting } from './orchestrator/lib/options.mjs';
import { DEFAULT_TOOL } from './default-tool.lib.mjs';
import { SHARE_GEOLOCATION_OPTION } from './geolocation-policy.lib.mjs';
// CLI configuration module for solve command
// Extracted from solve.mjs to keep files under 1500 lines

// This module expects 'use' to be passed in from the parent module
// to avoid duplicate use-m initialization issues

// Note: Strict options validation is now handled by yargs built-in .strict() mode (see below)
// This approach was adopted per issue #482 feedback to minimize custom code maintenance

import { detectMalformedFlags } from './option-suggestions.lib.mjs';
import { defaultModels, buildModelOptionDescription, resolveDefaultFallbackModel } from './models/index.mjs';
import { validateBranchName } from './solve.branch.lib.mjs';
import { getDefaultEscalationRange, isEscalateEnabled, resolveEscalationConfig, supportsModelEscalation } from './solve.escalate.lib.mjs';
import { getLinoYargsFactory, hideBin, normalizeCliArgs, parseCliArgumentsWithLino } from './cli-arguments.lib.mjs';
import { normalizeThinkLevel, ADAPTIVE_THINK_LEVEL } from './think-level.lib.mjs';
import { supportsAdaptiveThinking } from './config.lib.mjs';
import { resolvePromptModelForTool } from './thinking-prompt.lib.mjs';
import { normalizeSpeed } from './pricing-tier.lib.mjs';

// Re-export for use by telegram-bot.mjs (avoids extra import lines there)
export { detectMalformedFlags };

// Export an initialization function that accepts 'use'
export const initializeConfig = async () => ({ yargs: getLinoYargsFactory(), hideBin });

// Solve option definitions as a plain data structure.
// This is the single source of truth for all solve command options.
// Exported so hive.config.lib.mjs can automatically register solve options
// without manual duplication (see issue #1209).
// NOTE: Options with function defaults (like 'model') are defined inline in createYargsConfig
// and excluded from this map since functions cannot be cleanly shared as data
// (a `coerce` normalizer such as --speed's is fine: it is only read by yargs).
export const SOLVE_OPTION_DEFINITIONS = {
  'use-orchestrator': endpointOption,
  'share-geolocation': SHARE_GEOLOCATION_OPTION,
  resume: {
    type: 'string',
    description: 'Resume from a previous session ID (when limit was reached)',
    alias: 'r',
  },
  'working-directory': {
    type: 'string',
    description: 'Use specified working directory instead of creating a new temp directory. If directory does not exist, it will be created and the repository will be cloned. Essential for --resume to work correctly with Claude Code sessions.',
    alias: 'd',
  },
  'only-prepare-command': {
    type: 'boolean',
    description: 'Prepare and print the AI command without running it or writing to GitHub',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Prepare and print the AI command without running it or writing to GitHub (alias for --only-prepare-command)',
    alias: 'n',
  },
  'skip-tool-connection-check': {
    type: 'boolean',
    description: 'Skip tool connection check (useful in CI environments). Does NOT skip model validation.',
    default: false,
  },
  'skip-tool-check': {
    type: 'boolean',
    description: 'Alias for --skip-tool-connection-check (deprecated, use --skip-tool-connection-check instead)',
    default: false,
    hidden: true,
  },
  'skip-claude-check': {
    type: 'boolean',
    description: 'Alias for --skip-tool-connection-check (deprecated)',
    default: false,
    hidden: true,
  },
  'tool-update': {
    type: 'boolean',
    description: 'Check for a newer version of the agentic CLI before starting the task. Use --no-tool-update to skip.',
    default: true,
  },
  'tool-connection-check': {
    type: 'boolean',
    description: 'Perform tool connection check (enabled by default, use --no-tool-connection-check to skip). Does NOT affect model validation.',
    default: true,
    hidden: true,
  },
  'tool-check': {
    type: 'boolean',
    description: 'Alias for --tool-connection-check (deprecated)',
    default: true,
    hidden: true,
  },
  'auto-pull-request-creation': {
    type: 'boolean',
    description: 'Automatically create a draft pull request before running Claude',
    default: true,
  },
  verbose: {
    type: 'boolean',
    description: 'Enable verbose logging for debugging',
    alias: 'v',
    default: false,
  },
  fork: {
    type: 'boolean',
    description: "Fork the repository if you don't have write access",
    alias: 'f',
    default: false,
  },
  'auto-fork': {
    type: 'boolean',
    description: 'Automatically fork public repositories without write access (fails for private repos)',
    default: true,
  },
  'claude-file': {
    type: 'boolean',
    description: 'Create CLAUDE.md file for task details (mutually exclusive with --gitkeep-file)',
    default: false,
  },
  'gitkeep-file': {
    type: 'boolean',
    description: 'Create .gitkeep file instead of CLAUDE.md (default for all --tool values, mutually exclusive with --claude-file)',
    default: true,
  },
  'auto-gitkeep-file': {
    type: 'boolean',
    description: 'Automatically use .gitkeep if CLAUDE.md is in .gitignore (pre-checks before creating file)',
    default: true,
  },
  'force-git-keep-commit': {
    type: 'boolean',
    description: 'If the auto-PR placeholder (.gitkeep) is listed in .gitignore, commit it anyway with `git add -f` instead of stopping. Off by default.',
    default: false,
  },
  'remove-git-keep-from-git-ignore': {
    type: 'boolean',
    description: 'If the auto-PR placeholder (.gitkeep) is listed in .gitignore, remove that entry from .gitignore first, then commit normally. Off by default.',
    default: false,
  },
  'auto-support-agents-md-as-claude-md': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Temporarily copy AGENTS.md/agents.md to CLAUDE.md while Claude runs, then remove the temporary copy',
    default: false,
  },
  'do-not-shutdown-in-the-middle-of-working-session': {
    type: 'boolean',
    description: '[EXPERIMENTAL] On interrupt (CTRL+C / SIGTERM), do not abort the AI tool mid-run. If an AI working session is in progress, wait for it to finish, auto-commit any uncommitted changes, then shut down gracefully. If solve is only idle-waiting (e.g. for CI/CD), stop immediately. A second interrupt force-stops. hive passes this automatically to every /solve worker.',
    default: false,
  },
  'attach-logs': {
    type: 'boolean',
    description: "Upload the solution draft log file to the Pull Request on completion, together with that working session's cost estimation and context/token budget statistics (⚠️ WARNING: May expose sensitive data). Disabled means no log comment and no published budget statistics.",
    default: false,
  },
  'dangerously-skip-output-sanitization': {
    type: 'boolean',
    description: 'DANGEROUS: skip pattern-based sanitization of generated output. Active local token masking stays enabled unless --dangerously-skip-active-tokens-output-sanitization is also set.',
    default: false,
  },
  'dangerously-skip-code-output-sanitization': {
    type: 'boolean',
    description: 'DANGEROUS: allow generated code/file output to keep pattern-matched token-looking strings. Active local token masking stays enabled unless explicitly disabled.',
    default: false,
  },
  'dangerously-skip-active-tokens-output-sanitization': {
    type: 'boolean',
    description: 'DANGEROUS: skip masking known active local tokens in output. This is separate from other sanitization skip flags and should only be used for controlled debugging.',
    default: false,
  },
  // Issue #2134: one option decides what happens when a working session is
  // killed (out of memory, disk exhaustion, forced kill). The Telegram bot and
  // solve honour the exact same value, so the report never differs by surface.
  'on-session-kill': {
    type: 'string',
    description: 'What to do when a working session is killed (out of memory, disk full, forced kill): "resume" (default) starts a new working session from the killed one\'s last tool session id and says so in the pull request and in Telegram, "report" only describes exactly what happened without restarting anything. Can also be set with HIVE_MIND_ON_SESSION_KILL.',
    choices: ['report', 'resume'],
    // Issue #2189: a kill that is only ever *offered* for resume is a kill
    // nobody recovers from — the offer in the captured incident reached its
    // operator six hours late. Bounded by --session-kill-resume-attempts.
    default: 'resume',
  },
  'session-kill-resume-attempts': {
    type: 'number',
    description: 'Maximum number of automatic recovery working sessions started for one killed session when --on-session-kill=resume. Can also be set with HIVE_MIND_SESSION_KILL_RESUME_ATTEMPTS.',
    // Issue #2408: one attempt could not recover a second OOM in a long run.
    default: 3,
  },
  // Issue #2498: one OOM event can kill several sessions at once; staggering
  // their recoveries keeps them from rushing the same resources together.
  'session-kill-resume-delay': {
    type: 'string',
    description: 'Random delay in seconds, as "<min>-<max>" or a fixed "<seconds>" ("0" disables), waited before each automatic recovery after a kill, so sessions killed by the same out-of-memory event do not all restart at the same moment. Can also be set with HIVE_MIND_SESSION_KILL_RESUME_DELAY.',
    // Resolve the default after parsing so the environment can still override it.
    default: undefined,
    defaultDescription: '30-90',
  },
  // Issue #2395: the repeated-tool-call breaker (#2247, #2316) stopped sessions
  // that were waiting for CI, so it never runs unless explicitly enabled.
  'detect-repeated-tool-calls': {
    type: 'boolean',
    description: 'Stop the AI session when it repeats the same tool call with the same result (--repeated-tool-call-limit identical failing calls, or twice that many identical successful calls in a row). CI polling (gh pr checks, gh run view/watch, sleep, ...) is never counted. Disabled by default. Can also be enabled with HIVE_MIND_DETECT_REPEATED_TOOL_CALLS=true.',
    default: false,
  },
  'repeated-tool-call-limit': {
    type: 'number',
    description: 'Identical failing tool calls that stop the session when --detect-repeated-tool-calls is enabled (default: 10; identical successful calls need twice as many in a row; 0 disables). Can also be set with HIVE_MIND_REPEATED_TOOL_CALL_LIMIT.',
  },
  'auto-close-pull-request-on-fail': {
    type: 'boolean',
    description: 'Automatically close the pull request if execution fails',
    default: false,
  },
  'auto-continue': {
    type: 'boolean',
    description: 'Continue with existing PR when issue URL is provided (instead of creating new PR)',
    default: true,
  },
  'auto-resume-on-limit-reset': {
    type: 'boolean',
    description: 'Automatically resume when AI tool limit resets (maintains session context with --resume flag)',
    default: true,
  },
  'auto-restart-on-limit-reset': {
    type: 'boolean',
    description: 'Automatically restart when AI tool limit resets (fresh start without --resume flag)',
    default: false,
  },
  'session-type': {
    type: 'string',
    description: 'Internal: Session type for comment differentiation (new, resume, auto-resume, auto-restart)',
    choices: ['new', 'resume', 'auto-resume', 'auto-restart'],
    default: 'new',
    hidden: true,
  },
  'auto-resume-on-errors': {
    type: 'boolean',
    description: 'Automatically resume on network errors (503, etc.) with exponential backoff',
    default: false,
  },
  'auto-continue-only-on-new-comments': {
    type: 'boolean',
    description: 'Explicitly fail on absence of new comments in auto-continue or continue mode',
    default: false,
  },
  // Issue #4063: a fresh clone can already be "dirty" (e.g. a CRLF file marked
  // `text eol=crlf`). That used to stop every run on such a repository.
  'uncommitted-changes-after-clone': {
    type: 'string',
    description: "What to do when the working tree has uncommitted changes right after the clone: 'warn-ai' (default) continues and tells only the AI in its prompt, so it can fix the cause (details are logged with --verbose); 'warn-user' continues and logs a warning; 'warn-ai-and-user' does both; 'ignore' continues silently; 'fail' stops the run.",
    choices: ['warn-ai', 'warn-user', 'warn-ai-and-user', 'ignore', 'fail'],
    default: 'warn-ai',
  },
  'neutralize-checkout-conversion-artifacts': {
    type: 'boolean',
    description: 'Keep files that a fresh clone reports as modified although their bytes equal the commit (committed content that does not match .gitattributes, e.g. CRLF marked `text eol=crlf`) out of git status and the pull request, by unsetting their content conversion in the clone-local .git/info/attributes (default: true; use --no-neutralize-checkout-conversion-artifacts to disable).',
    default: true,
  },
  'auto-commit-uncommitted-changes': {
    type: 'boolean',
    description: 'Automatically commit and push uncommitted changes made by Claude (disabled by default)',
    default: false,
  },
  'auto-commit-to-recovery-branch': {
    type: 'boolean',
    description: 'On failures, preserve uncommitted work on a separate recovery/<branch> branch instead of committing it directly to the pull request branch (disabled by default; env HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH)',
    default: false,
  },
  'auto-restart-on-uncommitted-changes': {
    type: 'boolean',
    description: 'Automatically restart when uncommitted changes are detected to allow the tool to handle them (default: true, use --no-auto-restart-on-uncommitted-changes to disable)',
    default: true,
  },
  'auto-resume-on-uncommitted-changes': {
    type: 'boolean',
    description: 'EXPERIMENTAL: Automatically resume the previous Claude session when uncommitted changes are detected. Falls back to a fresh session when usable context headroom cannot be verified or is too low. Disabled by default; use --no-auto-resume-on-uncommitted-changes to switch it off explicitly.',
    default: false,
  },
  'auto-resume-on-uncommitted-changes-maximum-context-window-usage': {
    type: 'number',
    description: 'Maximum usable pre-compaction context usage (percent) that still allows --auto-resume-on-uncommitted-changes to resume. The usable limit respects --sub-session-size. At or above this threshold the tool starts a fresh session (default: 50).',
    default: 50,
  },
  'auto-restart-max-iterations': {
    type: 'number',
    description: 'Maximum number of auto-restart iterations before stopping (default: 5, 0 = unlimited)',
    default: 5,
  },
  // Issue #2182: the auto-restart-until-mergeable watch loop had no wall-clock
  // ceiling, so a pull request that could never merge kept a task "processing"
  // for 4d 12h 13m.
  'auto-restart-until-mergeable-timeout-hours': {
    type: 'number',
    description: 'Maximum hours the --auto-restart-until-mergeable/--auto-merge monitoring loop may run, excluding scheduled Antigravity quota waits (default: 24, 0 = unlimited)',
    default: 24,
  },
  // Issues #4082 and #4106: an optional window for feedback before readiness.
  'auto-restart-until-mergeable-review-window-minutes': {
    type: 'number',
    description: 'Minutes to wait for new reviews, review threads and comments before reporting "Ready to merge" in --auto-restart-until-mergeable (default: 0, no extra wait)',
    default: 0,
  },
  'auto-restart-on-unresolved-review-threads': {
    type: 'boolean',
    description: 'In --auto-restart-until-mergeable, restart the AI on unresolved pull request review threads (review bots included) and hold "Ready to merge" back while threads it was given stay unresolved (default: true)',
    default: true,
  },
  'check-merge-prerequisites': {
    type: 'boolean',
    description: 'Before "Ready to merge", check merge-order prerequisites declared in the PR description or session summary ("Depends on #12", "merge the companion PR first") and post "Ready for review — blocked by …" while they are unmet (default: true)',
    default: true,
  },
  // Issue #4081: review apps (Codex connector, CodeRabbit, …) review the PR
  // minutes after it is marked ready or pushed; their findings are feedback.
  'review-bots': {
    type: 'string',
    description: 'Comma-separated logins of automated PR review apps whose findings count as feedback and are waited for before "Ready to merge" ("default" = chatgpt-codex-connector[bot], coderabbitai[bot], copilot-pull-request-reviewer[bot], gemini-code-assist[bot], sourcery-ai[bot], qodo-merge-pro[bot], cursor[bot], greptile-apps[bot]; "default,my-reviewer[bot]" adds one; "none" disables). CI and deploy bots stay ignored',
    default: 'default',
  },
  'review-bots-wait-minutes': {
    type: 'number',
    description: 'In --auto-restart-until-mergeable/--auto-merge, maximum minutes to wait for a review app that is still reviewing the head commit before posting "Ready to merge" or merging; the AI prompt asks it to wait as long (default: 15, 0 = do not wait)',
    default: 15,
  },
  'resume-on-auto-restart': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Resume the previous Claude session on uncommitted-change auto-restart and send only a minimal restart prompt. Disabled by default.',
    default: false,
  },
  'auto-resume-max-iterations': {
    type: 'number',
    description: 'Maximum number of automatic resume/restart continuations after usage-limit resets (default: 5, 0 = unlimited)',
    default: 5,
  },
  'auto-resume-iteration': {
    type: 'number',
    description: 'Internal: current automatic resume/restart continuation count',
    default: 0,
    hidden: true,
  },
  // Issue #1886: carried-forward Anthropic cost from previous resume iterations.
  // The session JSONL accumulates the full session across limit-reset resumes,
  // but Anthropic's result-event total_cost_usd is scoped to a single process.
  // Threading the previous total here lets the resumed run display the
  // full-session Anthropic cost alongside the full-session public estimate,
  // instead of a misleading per-run figure. Internal/hidden: set automatically
  // by autoContinueWhenLimitResets when spawning the resumed solve process.
  'previous-anthropic-cost': {
    type: 'number',
    description: 'Internal: cumulative Anthropic total_cost_usd carried forward from previous resume iterations',
    default: 0,
    hidden: true,
  },
  'unsafe-forced-auto-merge': {
    type: 'boolean',
    description: 'DANGEROUS: try one admin merge of an explicit PR URL without a work session, review, security or CI checks. GitHub may refuse.',
    default: false,
  },
  'auto-merge': {
    type: 'boolean',
    description: 'Automatically merge the pull request when the working session is finished and all CI/CD statuses pass and PR is mergeable. Implies --auto-restart-until-mergeable.',
    default: false,
  },
  'auto-merge-completed-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as completed.',
    default: true,
  },
  'auto-merge-duplicate-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as a duplicate.',
    default: true,
  },
  'auto-merge-not-planned-issues': {
    type: 'boolean',
    description: 'Allow --auto-merge when the linked issue was closed as not planned.',
    default: false,
  },
  'auto-restart-until-mergeable': {
    type: 'boolean',
    description: 'Auto-restart until PR becomes mergeable (no iteration limit). Restarts on new comments from non-bot users, CI failures, merge conflicts, or other issues. Does NOT auto-merge.',
    default: true,
  },
  // Issue #1708/#2007: streaming-first feedback into the running tool session.
  // Claude, Agent, and Antigravity can use bidirectional stream-json stdin pipes;
  // other tools retain restart/resume fallback behavior until a verified
  // mid-session input protocol is wired into their solve runners.
  'auto-input-until-mergeable': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Feed new issue and PR events into the AI session. With --tool claude, --tool agent, or --tool antigravity and native stream-json input, this enables --accept-incomming-comments-as-input and queues events by default until the current step finishes. Tools without live JSON input use the restart/resume fallback through --auto-restart-until-mergeable. Codex app-server turn/steer is a candidate live input protocol. Disabled by default.',
    default: false,
  },
  'wait-for-all-actions-in-repository-before-mergeable': {
    type: 'boolean',
    description: 'Wait for ALL active GitHub Actions workflow runs in the entire repository to complete before declaring PR mergeable. When enabled, blocks merge if ANY CI/CD run in the repository is active, regardless of branch — this is a strict safety mode for repositories with cross-branch CI/CD coupling. Disabled by default.',
    default: false,
  },
  'wait-for-all-actions-in-repository-before-mergable': {
    type: 'boolean',
    description: 'Deprecated alias for --wait-for-all-actions-in-repository-before-mergeable (fixes typo).',
    hidden: true,
  },
  'auto-restart-on-non-updated-pull-request-description': {
    type: 'boolean',
    description: 'Automatically restart if PR title or description still contains auto-generated placeholder text after agent execution. Restarts with a hint about what was not updated.',
    default: false,
  },
  'continue-only-on-feedback': {
    type: 'boolean',
    description: 'Only continue if feedback is detected (works only with pull request link or issue link with --auto-continue)',
    default: false,
  },
  watch: {
    type: 'boolean',
    description: 'Monitor continuously for feedback and auto-restart when detected (stops when PR is merged)',
    alias: 'w',
    default: false,
  },
  'watch-interval': {
    type: 'number',
    description: 'Interval in seconds for checking feedback in watch mode (default: 60)',
    default: 60,
  },
  'auto-delete-branch-on-merge': {
    type: 'boolean',
    description: 'Automatically delete the branch after the pull request is merged in --watch mode or by --auto-merge. Enables full GitHub Flow support.',
    default: false,
  },
  // Issues #3354 to #3359: post-merge issue closing. No yargs default, so an
  // unset option falls back to its HIVE_MIND_* environment switch (on unless "false").
  'auto-close-linked-issues': {
    type: 'boolean',
    description: 'After a merge, close every issue the pull request description closes that GitHub left open (non-default base branch, or GitHub missed it), with a comment naming the PR and merge commit. Issues the description keeps open are never closed. With --no-auto-close-linked-issues they are only reported. Default: on (HIVE_MIND_AUTO_CLOSE_LINKED_ISSUES=false turns it off).',
    default: undefined,
  },
  'allow-cross-repository-closing': {
    type: 'boolean',
    description: 'Allow a closing reference to an issue in another repository when the author wrote it in the description (not in the link-repair block, and not a sub-issue of the pull request issue tree); it is closed explicitly after the merge. The link repair never adds one. Default: on (HIVE_MIND_ALLOW_CROSS_REPOSITORY_CLOSING=false restores the hard block).',
    default: undefined,
  },
  'close-completed-parents': {
    type: 'boolean',
    description: 'After closing issues on merge, walk up their parent issues (any repository) and close a parent whose sub-issues are all completed, whose description has no open task-list or "Done when" items, that nothing blocks and that no person reopened since; otherwise post or update one status comment. Default: on (HIVE_MIND_CLOSE_COMPLETED_PARENTS=false turns it off).',
    default: undefined,
  },
  'min-disk-space': {
    type: 'number',
    description: 'Minimum required disk space in MB (default: 10240)',
    default: 10240,
  },
  'log-dir': {
    type: 'string',
    description: 'Directory to save log files (defaults to current working directory)',
    alias: 'l',
  },
  'native-goal': {
    type: 'boolean',
    description: 'For --tool antigravity, run the worker in native /goal mode and require its completion marker. Default: false.',
    default: false,
  },
  think: {
    type: 'string',
    description:
      'Thinking level hint. Levels include off, minimal, low, medium, high, xhigh, max and ultra, plus adaptive for Claude and persistent for supported Codex models. ' +
      'Off synonyms (all mean disabled, or the closest safe equivalent): off/disable/disabled/no/none. Omitted means default: auto when supported, otherwise minimum. Minimum selects off or the lowest fixed tier, never auto. Explicit auto requires adaptive Claude or advertised Codex auto support. ' +
      'Numeric intensities are accepted for precision: percentages 0%..100%, fractions 0.0..1.0, and the integers 0 (off) and 1 (max). ' +
      '`adaptive` requests provider-managed adaptive thinking and fails immediately for models/tools that do not support it (only adaptive-only Claude models: Opus 4.7+, Fable 5, Mythos 5, Sonnet 5). ' +
      'For Claude, levels translate to --thinking-budget for Claude Code >= 2.1.12 (off=0, minimal=~4000, low=~8000, medium=~16000, high=~24000, xhigh/ultra/max=31999) and to CLAUDE_CODE_EFFORT_LEVEL when supported (minimal→low). Adaptive-only models that cannot disable thinking use their lowest effort for off. ' +
      '`ultra` maps to the highest supported Claude effort (Claude "ultracode"-class reasoning). ' +
      'Codex selects the closest supported effort. Off uses none when available and low on GPT-6.3 Astra. Ultra uses a rollout token budget cap. Persistent lets supported models keep working on long-running tasks.',
    default: 'default',
  },
  'thinking-budget': {
    type: 'number',
    description: 'Thinking token budget. For Claude Code, controls MAX_THINKING_TOKENS (0-31999 by default). For Codex, enables finer reasoning-effort mapping (minimal/low/medium/high) capped at xhigh; the deepest single-agent `max` and the multi-agent `ultra` effort must be requested explicitly via --think max / --think ultra.',
    default: undefined,
  },
  'rollout-token-budget': {
    type: 'number',
    description: 'Codex rollout token budget (turn-level cap) paired with the multi-agent `--think ultra` effort to limit delegation costs. Default: 500000. Only applied when --think ultra selects the ultra reasoning effort.',
    default: undefined,
  },
  'thinking-budget-claude-minimum-version': {
    type: 'string',
    description: 'Minimum Claude Code version that supports --thinking-budget (MAX_THINKING_TOKENS env var). Versions below this use thinking keywords instead.',
    default: '2.1.12',
  },
  'max-thinking-budget': {
    type: 'number',
    description: 'Maximum thinking budget for calculating --think level mappings (default: 31999 for Claude Code). Values: off=0, low=max/4, medium=max/2, high=max*3/4, max=max.',
    default: 31999,
  },
  'sub-session-size': {
    type: 'string',
    description: 'Cap on sub-session size between auto-compaction events. Accepts a token count (e.g. 150k, 1m, 200000), a percentage of the model context window (e.g. 50%), or "default" to keep the tool\'s built-in threshold. Default: 150k. For Claude this maps to CLAUDE_CODE_AUTO_COMPACT_WINDOW + CLAUDE_AUTOCOMPACT_PCT_OVERRIDE env vars. For Codex this maps to -c model_auto_compact_token_limit.',
    default: '150k',
  },
  'disable-1m-context': {
    type: 'boolean',
    description: 'Hold the model to its short-context (cheapest) pricing tier instead of the 1M extended window. Default: auto — short context unless --sub-session-size asks for more than the short tier (e.g. --sub-session-size 500k) or the model has a [1m] suffix. Pass --disable-1m-context to force short context, or --no-disable-1m-context to allow the 1M window. Short tiers: Claude 200K (Haiku 5.5: 100K), Codex/OpenAI 272K, Gemini Pro 200K, Qwen3 Coder Plus/Flash 256K. For Claude this sets CLAUDE_CODE_DISABLE_1M_CONTEXT=1 and passes plain model names; for Codex -c model_context_window=272000; for Gemini/Qwen the compaction threshold.',
    default: undefined,
  },
  speed: {
    type: 'string',
    description: 'Service/speed tier: standard (default, cheapest normal tier), flex (Codex/OpenAI only, ~0.5x price = Batch API rates, slower and may be queued; aliases: batch, slow, economy), fast (priority, ~2x price), ultrafast (Codex only, up to 8x). Claude: standard/flex set CLAUDE_CODE_DISABLE_FAST_MODE=1, fast/ultrafast leave Claude Code fast mode to your Claude settings. Codex: -c service_tier=default|flex|fast|ultrafast.',
    // coerce (not yargs `choices`) so the documented aliases are accepted and normalized.
    coerce: normalizeSpeed,
    default: 'standard',
  },
  'fallback-model': {
    type: 'string',
    description: 'Fallback model to switch to on model capacity/overload errors (and, for Fable 5, on safety-classifier refusals). When supported, retries resume the same session with this model. An explicit value is pinned exactly; the built-in defaults form a chain that steps to the next-closest model on repeated capacity errors. Claude fable steps down through fable-5-1, fable-5 and opus. Codex gpt-6.3-astra and gpt-6.2-astra step down through gpt-6.2-sol, gpt-6.1-sol, gpt-6-sol, gpt-5.6-sol, gpt-5.6-terra, gpt-5.5 and gpt-5.4.',
    default: undefined,
  },
  'sub-agent-model': {
    type: 'string',
    description: 'Claude Code subagent/agent-team model override. Sets CLAUDE_CODE_SUBAGENT_MODEL only when provided. Accepts Claude model aliases, full model IDs, or "inherit" to use normal Claude Code subagent model resolution. Only works with --tool claude.',
    default: undefined,
  },
  'show-thinking-content': {
    type: 'boolean',
    description: 'Show thinking content in Claude responses. Opus 4.7+ omits thinking content by default (applies to Opus 4.8 and Opus 5 as well); this option opts in to receive summarized thinking blocks. Disabled by default. Only affects --tool claude.',
    default: false,
  },
  'prompt-plan-sub-agent': {
    type: 'boolean',
    description: 'Encourage AI to use a planning sub-agent or planning workflow for initial planning. Supported for --tool claude, --tool codex, and --tool antigravity.',
    default: false,
  },
  'base-branch': {
    type: 'string',
    description: 'Target branch for the pull request (defaults to repository default branch)',
    alias: 'b',
  },
  sentry: {
    type: 'boolean',
    description: 'Enable Sentry error tracking and monitoring (disabled by default for privacy; use --sentry to enable)',
    default: false,
  },
  'auto-cleanup': {
    type: 'boolean',
    description: 'Automatically delete temporary working directory on completion (error, success, or CTRL+C). Default: true for private repos, false for public repos. Use explicit flag to override.',
    default: undefined,
  },
  'docker-image-reclaim': {
    type: 'string',
    description: "Reclaim superseded docker images on the success path: 'superseded' (older Hive Mind tags + dangling), 'dangling' (dangling only) or 'none'. Default: follows --auto-cleanup.",
    default: undefined,
  },
  'auto-merge-default-branch-to-pull-request-branch': {
    type: 'boolean',
    description: 'Automatically merge the default branch to the pull request branch when continuing work (only in continue mode)',
    default: false,
  },
  'allow-fork-divergence-resolution-using-force-push-with-lease': {
    type: 'boolean',
    description: 'Allow automatic force-push (--force-with-lease) when fork diverges from upstream (DANGEROUS: can overwrite fork history)',
    default: false,
  },
  'allow-force-non-fork-repository-deletion': {
    type: 'boolean',
    description: 'Allow deletion of non-fork repositories even when they contain additional commits that would be lost (DANGEROUS: data loss possible)',
    default: false,
  },
  'allow-to-push-to-contributors-pull-requests-as-maintainer': {
    type: 'boolean',
    description: 'Compatibility option. Continuing an outside fork PR now always requires maintainer edits, independent of --auto-fork.',
    default: false,
  },
  'prefix-fork-name-with-owner-name': {
    type: 'boolean',
    description: 'Prefix fork name with original owner name (e.g., "owner-repo" instead of "repo"). Useful when forking repositories with same name from different owners.',
    default: true,
  },
  tool: {
    type: 'string',
    description: 'AI tool to use for solving issues',
    choices: ['claude', 'opencode', 'codex', 'agent', 'qwen', 'gemini', 'antigravity'],
    default: DEFAULT_TOOL,
  },
  // Issue #2229: commits authored by Formal AI have to carry the trailers and
  // the evidence bundle its self-hosting metric reads, or they cannot be
  // attributed. 'auto' derives that from --model, which is what most runs want.
  attribution: {
    type: 'string',
    description: "Attribution recorded on commits the AI authors. 'auto' attributes to Formal AI when --model formal-ai is used, 'formal-ai' forces it, 'none' disables it.",
    choices: ['auto', 'formal-ai', 'none'],
    default: 'auto',
  },
  plan: {
    type: 'boolean',
    description: 'Run a planning phase before execution. Claude defaults to Opus for planning and Sonnet for execution. Antigravity defaults to the selected worker model for both phases.',
    default: false,
  },
  'plan-model': {
    type: 'string',
    description: 'Model to use for the planning phase with Claude or Antigravity. Use --model or --worker-model to select a separate execution model.',
    default: undefined,
  },
  'worker-model': {
    type: 'string',
    description: 'Alias for --model: Model to use for execution/worker mode when --plan-model is specified. When used with --plan-model, sets ANTHROPIC_DEFAULT_SONNET_MODEL for Claude Code opusplan mode.',
    default: undefined,
  },
  'execute-tool-with-bun': {
    type: 'boolean',
    description: 'Execute the AI tool using bunx (experimental, may improve speed and memory usage)',
    default: false,
  },
  'enable-workspaces': {
    type: 'boolean',
    description: 'Use separate workspace directory structure with repository/ and tmp/ folders. Works with all tools. Experimental feature.',
    default: false,
  },
  'interactive-mode': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Post tool output as PR comments in real-time. Supported for --tool claude, --tool codex, and --tool antigravity.',
    default: false,
  },
  // Issue #1843: render images that Claude/Codex read/write inline in the PR
  // comments interactive mode posts. Images are committed to hidden custom Git
  // refs and embedded via commit-SHA ?raw=true blob URLs (GitHub strips data: URIs).
  // Disable with --no-interactive-image-upload to fall back to a metadata note.
  'interactive-image-upload': {
    type: 'boolean',
    description: '[EXPERIMENTAL] When --interactive-mode is on, upload images read/written by the AI to hidden custom Git refs (refs/hive-mind-media/...) and embed them inline in PR comments. Enabled by default; use --no-interactive-image-upload to disable.',
    default: true,
  },
  // Issue #817: Bidirectional interactive options
  'accept-incomming-comments-as-input': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Accept new PR/issue comments as input for the running stream-json tool during execution, excluding comments generated by solve itself. Supported for claude, agent, and antigravity with native stream-json input. Disabled by default.',
    default: false,
  },
  'exclude-all-own-incomming-comments-from-input': {
    type: 'boolean',
    description: '[EXPERIMENTAL] When combined with --accept-incomming-comments-as-input, also exclude comments written by the same GitHub user that solve runs as (prevents self-talk). Disabled by default.',
    default: false,
  },
  'bidirectional-interactive-mode': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Enable --interactive-mode, --accept-incomming-comments-as-input and --exclude-all-own-incomming-comments-from-input together. Supported for claude, agent, and antigravity with native stream-json input.',
    default: false,
  },
  // Issue #1708: Comment delivery mode for --accept-incomming-comments-as-input.
  // --stream-comments-to-input: forward comments immediately as they arrive
  //   (the default for --accept-incomming-comments-as-input on its own; matches
  //   the existing #817 behavior of pushing comments to the stream-json tool as soon as
  //   pollIncomingComments sees them).
  // --queue-comments-to-input: hold comments until the AI signals it is idle
  //   (waiting for input), then flush the queue. Used by
  //   --auto-input-until-mergeable so the model finishes the current step
  //   before getting interrupted with new instructions.
  // The two flags are mutually exclusive; if both are set, queue mode wins.
  'stream-comments-to-input': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Forward each new PR/issue comment to a tool that accepts live input. This is the default for --accept-incomming-comments-as-input on its own. Antigravity delivers the comment on the next turn. If both delivery flags are set, --queue-comments-to-input takes precedence.',
    default: false,
  },
  'queue-comments-to-input': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Queue new PR/issue comments until the AI signals it is idle. This is the default delivery mode for --auto-input-until-mergeable on tools that accept live input. If both delivery flags are set, queue mode takes precedence.',
    default: false,
  },
  // Issue #2164: route the task's model traffic through a `hive-mind-router`
  //   sidecar instead of bind-mounting the operator's vendor credentials into
  //   the task container. The task then holds a token scoped to itself alone,
  //   every request lands in that token's own audit log, and the subscription
  //   never leaves the sidecar. Experimental: `--model formal-ai` is served
  //   through the router, but the Formal AI sidecar's own upstream calls are
  //   not routed yet (see docs/ROUTER.md).
  'use-router': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Route model traffic through the hive-mind-router sidecar instead of mounting Claude/Codex credentials into the task container. Each task receives its own scoped, short-lived token and its own request log, and the AI subscription stays in the router. Requires --isolation docker (or the Telegram bot in docker isolation mode).',
    default: false,
  },
  'prompt-explore-sub-agent': {
    type: 'boolean',
    description: 'Encourage AI to use Explore-style sub-agent workflow for codebase exploration. Supported for --tool claude, --tool codex, and --tool antigravity.',
    default: false,
  },
  'prompt-general-purpose-sub-agent': {
    type: 'boolean',
    description: 'Prompt AI to use general-purpose sub agents for processing large tasks with multiple files/folders. Supported for --tool claude, --tool codex, and --tool antigravity.',
    default: false,
  },
  'tokens-budget-stats': {
    type: 'boolean',
    description: 'Show detailed token budget statistics including context window usage and ratios (enabled by default, use --no-tokens-budget-stats to disable). Shown in the terminal; publishing them to the pull request additionally requires --attach-logs, and they appear only in the working session log comment (never in the working session summary). Supported for --tool claude, --tool codex, and any tool that returns detailed token usage.',
    default: true,
  },
  'prompt-issue-reporting': {
    type: 'boolean',
    description: 'Enable automatic issue creation for spotted bugs/errors not related to main task. Issues will include reproducible examples, workarounds, and fix suggestions. Works for both current and third-party repositories. Supported for --tool claude and --tool codex.',
    default: false,
  },
  'prompt-architecture-care': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Include guidance for managing REQUIREMENTS.md and ARCHITECTURE.md files. When enabled, agents will update these documentation files when changes affect requirements or architecture.',
    default: false,
  },
  'prompt-case-studies': {
    type: 'boolean',
    description: 'Create comprehensive case study documentation for the issue including logs, analysis, timeline, root cause investigation, and proposed solutions. Organizes findings into ./docs/case-studies/issue-{id}/ directory. Supported for --tool claude and --tool codex.',
    default: false,
  },
  'development-log': {
    type: 'boolean',
    description: 'Prompt for issue-data collection under ./dev/log/issues/{issue-id}/pulls/{pull-id}, preserve native tool state under sessions/{UUID}, and commit the artifacts when solve finishes. Supported for every tool.',
    default: false,
  },
  'deep-analysis': {
    type: 'boolean',
    description: 'Prompt for issue-type-aware deep analysis, online research, complete requirement coverage, and solution planning. Data collection under ./dev/log is included only when --development-log is also enabled. Supported for every tool.',
    default: false,
  },
  'update-all-dependencies': {
    type: 'boolean',
    description: 'Prompt for updating every dependency of every ecosystem in the repository to its latest version (manifests, lockfiles, base images, GitHub Actions and toolchain pins), crossing major versions deliberately and adopting the new upstream features instead of hand-rolled equivalents. Disabled by default. Supported for every tool.',
    default: false,
  },
  'report-dependencies-issues': {
    type: 'boolean',
    description: 'Prompt for reporting general logic, duplicated code, missing features and bugs that require local workarounds to dependency upstreams, while keeping workarounds so the pull request can proceed. Enabled by --update-all-dependencies; use --no-report-dependencies-issues to disable separately. Supported for every tool.',
    // Preserve an omitted value so the dependency-update default cannot
    // overwrite an explicit false during solve/hive/Telegram passthrough.
    default: undefined,
    defaultDescription: 'enabled with --update-all-dependencies',
  },
  'use-handoff': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Enable the HANDOFF.md continuity Agent Skill so a session can continue the work of a previous session — even when a different AI tool is used (e.g. Claude and Codex continuing each other in the same pull request). A real SKILL.md (the open Agent Skills standard) is deployed into the working directory so each tool loads it natively (.claude/skills/handoff/ for Claude, .agents/skills/handoff/ for Codex and Antigravity). The AI reads HANDOFF.md (repository root) first when present and keeps it updated with task, current state, decisions, next steps, gotchas, and critical files. HANDOFF.md is committed to the PR branch so it persists across the ephemeral per-session working directories; the SKILL.md itself is re-deployed each session and git-excluded so it never pollutes the PR. The same skill file is used for --tool claude, --tool codex, and --tool antigravity. Disabled by default.',
    default: false,
  },
  'prompt-playwright-mcp': {
    type: 'boolean',
    description: 'Enable Playwright MCP browser automation hints in system prompt (enabled by default, only takes effect if Playwright MCP is installed). Use --no-prompt-playwright-mcp to disable. Supported for claude, codex, opencode, agent, qwen, gemini, and antigravity.',
    default: true,
  },
  'prompt-check-sibling-pull-requests': {
    type: 'boolean',
    description: 'Include prompt to check related/sibling pull requests when studying related work. Enabled by default, use --no-prompt-check-sibling-pull-requests to disable.',
    default: true,
  },
  'github-rate-limits-logging': {
    type: 'boolean',
    description: 'Log GitHub API rate-limit usage after each centralized gh command retry wrapper call. Disabled by default; use --github-rate-limits-logging to enable.',
    default: false,
  },
  'prompt-experiments-folder': {
    type: 'string',
    description: 'Path to experiments folder used in system prompt. Set to empty string to disable experiments folder prompt. Default: ./experiments',
    default: './experiments',
  },
  'prompt-examples-folder': {
    type: 'string',
    description: 'Path to examples folder used in system prompt. Set to empty string to disable examples folder prompt. Default: ./examples',
    default: './examples',
  },
  'playwright-mcp': {
    type: 'boolean',
    description: 'Enable Playwright MCP for this session (enabled by default). Use --no-playwright-mcp to physically disable the Playwright server for claude, codex, opencode, agent, qwen, and gemini. Antigravity skips managed server registration and denies tool access on Playwright servers configured globally or in the workspace. Also disables --prompt-playwright-mcp and --playwright-mcp-auto-cleanup.',
    default: true,
  },
  'playwright-mcp-auto-cleanup': {
    type: 'boolean',
    description: 'Automatically remove .playwright-mcp/ folder before checking for uncommitted changes. This prevents browser automation artifacts from triggering auto-restart. Use --no-playwright-mcp-auto-cleanup to keep the folder for debugging.',
    default: true,
  },
  'playwright-skill': {
    type: 'boolean',
    description: 'Deploy the Playwright CLI skills (playwright-cli install --skills) into the task workspace so the agent can drive a browser through the CLI instead of, or in addition to, the Playwright MCP server. Default: MCP only. --playwright-skill: MCP + skill. --no-playwright-mcp --playwright-skill: skill only.',
    default: false,
  },
  'useless-tools-disabled': {
    type: 'boolean',
    description: 'Disable Claude Code built-in tools and MCP servers that have no value (and may be harmful) in autonomous headless runs: AskUserQuestion, CronCreate/Delete/List, EnterPlanMode/ExitPlanMode, EnterWorktree/ExitWorktree, Monitor, NotebookEdit, PushNotification, RemoteTrigger, ScheduleWakeup, and the claude.ai Gmail/Drive/Calendar OAuth connectors. Default: true. Use --no-useless-tools-disabled to keep them enabled. Supported for --tool claude.',
    default: true,
  },
  'agent-memory-disabled': {
    type: 'boolean',
    description: 'Disable cross-task memory and the permission classifier where the tool exposes controls. Antigravity has no documented cross-task memory switch. For --tool codex: -c features.memories=false and -c features.external_agent_memory_import=false. For --tool gemini: tools.exclude=[save_memory] and experimental.autoMemory=false. For --tool qwen: the same, plus memory.enableManagedAutoMemory=false and memory.enableManagedAutoDream=false. --tool opencode and --tool agent have no cross-session memory feature. Default: true; --no-agent-memory-disabled lets those tools keep their own memory. For --tool claude the same switches (CLAUDE_CODE_DISABLE_AUTO_MEMORY, CLAUDE_CODE_DISABLE_ORG_MEMORY, autoMemoryEnabled=false, permissions.disableAutoMode=disable) are part of the quiet configuration baked into the Docker image, so they stay off regardless of this flag.',
    default: true,
  },
  'auxiliary-model-calls-disabled': {
    type: 'boolean',
    description:
      'Disable supported auxiliary model calls for safety classification, conversation titles, recap, narration, next-prompt suggestions, and per-tool-batch summaries. Antigravity exposes no documented switch for auxiliary model calls. Summarization is the exception and stays on: auto-compaction is what lets a long-horizon task survive its context window, and no compaction switch is ever touched. For --tool codex: -c features.personality=false (native goals stay on). For --tool gemini: model.skipNextSpeakerCheck=true and tools.disableLLMCorrection=true. For --tool qwen: model.skipNextSpeakerCheck=true, experimental.emitToolUseSummaries=false and ui.enableFollowupSuggestions=false. For --tool opencode: the built-in `title` and `summary` agents are disabled in the per-task opencode.json, while `compaction` stays enabled. --tool agent makes none of these calls by default (--generate-title defaults to false, --summarize-session stays on). Default: true; --no-auxiliary-model-calls-disabled lets those tools make the calls. For --tool claude the same switches (CLAUDE_CODE_CLASSIFIER_SUMMARY, CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES, CLAUDE_CODE_ENABLE_NARRATION, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, CLAUDE_CODE_ENABLE_REMOTE_RECAP, all pinned to 0) are part of the quiet configuration baked into the Docker image, so they stay off regardless of this flag.',
    default: true,
  },
  'agent-config-auto-repair': {
    type: 'boolean',
    description: 'Automatically repair audited global Claude/Codex configuration before a task starts (enabled by default). Unrepaired findings stop execution. Use --no-agent-config-auto-repair to inspect without changing configuration; a contaminated configuration still blocks tasks.',
    default: true,
  },
  'auto-gh-configuration-repair': {
    type: 'boolean',
    description: 'Automatically repair git configuration using gh-setup-git-identity --repair when git identity is not configured. Requires gh-setup-git-identity to be installed.',
    default: false,
  },
  'prompt-subagents-via-agent-commander': {
    type: 'boolean',
    description: 'Guide AI to delegate through the agent-commander CLI (start-agent) using supported agent types (claude, opencode, codex, agent, qwen, gemini). Supported for --tool claude, --tool codex, and --tool antigravity. Requires agent-commander.',
    default: false,
  },
  'use-agent-commander': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Execute the selected AI tool through agent-commander instead of the embedded hive-mind tool adapter. Disabled by default.',
    default: false,
    hidden: true,
  },
  'auto-init-repository': {
    type: 'boolean',
    description: 'Automatically initialize empty repositories by creating a simple README.md file. Only works when you have write access to the repository. This allows branch creation and pull request workflows to proceed on repositories that have no commits.',
    default: false,
  },
  'auto-report-issue': {
    type: 'boolean',
    description: 'Automatically create a GitHub issue on failure without prompting (non-interactive mode). The issue includes error details, logs, and case study analysis instructions. Sets issue type and label to bug.',
    default: false,
  },
  'disable-report-issue': {
    type: 'boolean',
    description: 'Disable error issue creation entirely (no prompt, no automatic creation). Overrides --auto-report-issue if both are specified.',
    default: false,
  },
  'disable-issue-auto-creation-on-error': {
    type: 'boolean',
    description: 'Disable creating a new GitHub error-report issue when solve fails, including the interactive prompt. This does not disable posting failure logs or comments to the original issue or pull request.',
    default: false,
  },
  'attach-solution-summary': {
    type: 'boolean',
    description: 'Attach the AI working session summary (from the result field) as a comment to the PR/issue after every working session. The summary is extracted from the AI tool JSON output and posted under a "Working session summary" header. Applies to the top-level run, auto-restart-until-mergeable iterations, and watch-mode iterations.',
    default: false,
  },
  'auto-attach-solution-summary': {
    type: 'boolean',
    description: 'Automatically attach a "Working session summary" comment at the end of any working session in which the AI did not create any comments itself. This provides visible feedback when the AI completes silently, including inside auto-restart-until-mergeable and watch-mode iterations. Enabled by default; use --no-auto-attach-solution-summary to disable.',
    default: true,
  },
  'auto-accept-invite': {
    type: 'boolean',
    description: 'Automatically accept the pending GitHub repository or organization invitation for the specific repository/organization being solved, before checking write access. Unlike /accept_invites which accepts all pending invitations, this only accepts the invite for the target repo/org. Enabled by default; use --no-auto-accept-invite to disable.',
    default: true,
  },
  'requirements-report': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Ask the AI tool for a requirements report in the pull request description (a JSON inventory of every issue requirement with evidence, tied to the current commit), restart it until the report is complete, and require that report before any automated merge. Disabled by default: without it no prompt mentions the report and the merge guard checks only the issue links. HIVE_MIND_REQUIREMENTS_REPORT=true enables it for processes without this flag, such as the merge queue.',
    default: undefined,
  },
  'prompt-ensure-all-requirements-are-met': {
    type: 'boolean',
    description: '[EXPERIMENTAL] Add a prompt hint to the system prompt to ensure all changes are correct, consistent, validated, tested, logged and fully meet all discussed requirements. Enabled automatically by --finalize during finalize cycle iterations only.',
    default: false,
  },
  finalize: {
    type: 'number',
    description: '[EXPERIMENTAL] After the main solve completes, automatically restart the AI tool N times (default: 1) with a requirements-check prompt to verify all requirements are met. Use --finalize-model to override the model for finalize iterations.',
    default: 0,
  },
  'finalize-model': {
    type: 'string',
    description: '[EXPERIMENTAL] Model to use for --finalize iterations. Defaults to the same model as --model.',
    default: undefined,
  },
  'keep-working-until-all-requirements-are-fully-done': {
    type: 'string',
    description: '[EXPERIMENTAL] After the main solve completes, scan the pull request description, the AI solution summary and changed markdown documents for strong indicators of deferred/delayed/out-of-scope work (e.g. "future work", "out of scope", "deferred", "follow-up PR", "TODO") and automatically restart the AI tool to finish everything in this single pull request. Accepts a number of restarts (default: 5), or "forever"/"unlimited" to remove the limit. Bare flag means the default of 5.',
    alias: ['keep-going-until-all-requirements-are-fully-done', 'keep-working', 'keep-going'],
    default: undefined,
  },
  'ensure-all-sub-issues-addressed': {
    type: 'string',
    description: '[EXPERIMENTAL] After the main solve completes, check that the pull request description closes every GitHub native sub-issue of the issue being solved with a reference GitHub actually recognizes. When references are missing, automatically restart the AI tool and ask it to double check that each of those sub-issues was really addressed in this single pull request. Accepts a number of restarts (default: 5), or "forever"/"unlimited" to remove the limit. Bare flag means the default of 5. Enabled automatically when solving a repository URL; there the closing references required by the combined issue body are checked too, and --auto-merge is held back while any of them is missing.',
    alias: ['ensure-all-sub-issues', 'ensure-sub-issues'],
    default: undefined,
  },
  'skip-issue-labels': {
    type: 'string',
    description: 'Repository mode only (solving a repository URL): comma separated issue labels that mark an open issue as not work, so it is left out of the combined issue and its closing references. Default: "hive-mind:skip,dashboard,status". Use "none" to skip no labels. Issues whose body contains <!-- hive-mind:skip --> are always left out.',
    default: undefined,
  },
  'include-bot-issues': {
    type: 'boolean',
    description: 'Repository mode only (solving a repository URL): also select open issues opened by bots (reports, dashboards). By default they are left out of the combined issue and its closing references, and listed with the reason.',
    default: false,
  },
  escalate: {
    type: 'string',
    description: '[EXPERIMENTAL] Start with a smaller model and escalate while work remains. Use a single tier or a "<lower>-<upper>" range. Claude tiers are haiku, sonnet, opus, and fable (default sonnet-fable). Antigravity tiers are flash and neon (default flash-neon).',
    default: undefined,
  },
  'escalate-from': {
    type: 'string',
    description: "[EXPERIMENTAL] Start solving from the given model tier or model alias and escalate to the top of the selected tool's ladder while unfinished work remains. Takes precedence over --escalate when both are given.",
    default: undefined,
  },
  'escalate-steps': {
    type: 'number',
    description: '[EXPERIMENTAL] How many working sessions to keep each model tier before escalating to the next one (default: 1). For example 2 keeps the lower tier for two working sessions, then the next tier for two, and so on. Only used with --escalate / --escalate-from.',
    default: 1,
  },
  'working-session-live-progress': {
    type: 'string',
    description: '[EXPERIMENTAL] Enable live progress monitoring. Accepts "comment" (default, updates a per-session PR comment) or "pr" (updates PR description). Plain --working-session-live-progress means "comment". Works with or without --interactive-mode.',
    default: false,
  },
  language: {
    type: 'string',
    description: 'Default language for both --ui-language and --work-language (en, ru, zh, hi). Defaults to detected system locale. Each track can be overridden independently.',
    choices: ['en', 'ru', 'zh', 'hi'],
  },
  'ui-language': {
    type: 'string',
    description: 'Language for user-facing output (en, ru, zh, hi). Affects terminal status/error messages and bot-generated PR/issue comments. Defaults to --language.',
    choices: ['en', 'ru', 'zh', 'hi'],
  },
  'work-language': {
    type: 'string',
    description: "Working language passed to the AI tool (Claude/Codex/etc). Used as the tool's preferred language for translations and prompts. Defaults to --language.",
    choices: ['en', 'ru', 'zh', 'hi'],
  },
  'prompt-language': {
    type: 'string',
    description: 'Deprecated alias for --work-language.',
    choices: ['en', 'ru', 'zh', 'hi'],
    hidden: true,
  },
  'auto-language': {
    type: 'boolean',
    description: 'Experimental and disabled by default. Automatically detect the target issue or pull request language and set the AI work language to English or Russian when one language has more than 51% of all words. Explicit --work-language or --prompt-language takes precedence.',
    default: false,
  },
  // Issue #1809: gemini-cli native flags surfaced as solve.mjs options so users
  // can control sandboxing, extensions and MCP server allow-lists per run.
  'gemini-sandbox': {
    type: 'boolean',
    description: 'Run gemini-cli inside its sandbox (passes --sandbox to gemini-cli). Only used when --tool gemini.',
    default: false,
  },
  'gemini-extensions': {
    type: 'string',
    description: 'Comma-separated list of gemini-cli extensions to load (passes --extensions to gemini-cli). Only used when --tool gemini.',
  },
  'gemini-include-directories': {
    type: 'string',
    description: 'Extra directories to expose to gemini-cli (passes --include-directories to gemini-cli, in addition to tempDir/workspaceTmpDir which are always included). Only used when --tool gemini.',
  },
  'gemini-allowed-mcp-servers': {
    type: 'string',
    description: 'Comma-separated list of MCP server names that gemini-cli is allowed to call (passes --allowed-mcp-server-names to gemini-cli). Only used when --tool gemini.',
  },
  // Issue #2102: the Codex capability preflight discovers requirements from the
  // issue text and the target repository's agent instruction files (AGENTS.md,
  // CLAUDE.md, .codex/). This is the escape hatch for a requirement no document
  // states — codex's own `request_plugin_install` can never install anything
  // under `codex exec`, so declaring it here is the only way in.
  'require-codex-plugin': {
    type: 'string',
    description: 'Comma-separated list of Codex plugins (plugin@marketplace) that must be installed into the scoped CODEX_HOME before codex exec starts, in addition to the ones discovered from the issue text and the repository AGENTS.md/CLAUDE.md files. Fails the run when a listed plugin is unavailable. Equivalent to HIVE_MIND_CODEX_REQUIRED_PLUGINS. Only used when --tool codex.',
  },
};

function hasRawOption(rawArgs, optionName) {
  return rawArgs.some(arg => arg === optionName || arg.startsWith(`${optionName}=`));
}

// Function to create yargs configuration - avoids duplication
export const createYargsConfig = yargsInstance => {
  let config = yargsInstance
    .usage('Usage: solve.mjs <issue-url> [options]')
    .command('$0 <issue-url>', 'Solve a GitHub issue or pull request', yargs => {
      yargs.positional('issue-url', {
        type: 'string',
        description: 'The GitHub issue URL to solve',
      });
    })
    .fail((msg, err) => {
      // Custom fail handler to suppress yargs error output
      // Errors will be handled in the parseArguments catch block
      if (err) throw err; // Rethrow actual errors
      // For validation errors, throw a clean error object with the message
      const error = new Error(msg);
      error.name = 'YargsValidationError';
      throw error;
    });

  // Register all options from the definitions map
  for (const [name, def] of Object.entries(SOLVE_OPTION_DEFINITIONS)) {
    config = config.option(name, def);
  }

  // 'model' has a dynamic default function, so it's defined inline (not in SOLVE_OPTION_DEFINITIONS)
  config = config
    .option('model', {
      type: 'string',
      description: buildModelOptionDescription(),
      alias: ['m', 'worker-model'],
      default: currentParsedArgs => {
        // Dynamic default based on tool selection (Issue #1473: centralized in models/index.mjs)
        return defaultModels[currentParsedArgs?.tool] || defaultModels[DEFAULT_TOOL];
      },
    })
    .parserConfiguration({
      'boolean-negation': true,
    })
    // Issue #2038 + #2041: normalize/validate --think during parsing (off synonyms,
    // minimal, adaptive, percentages/fractions/0|1; fail fast on unsupported adaptive)
    // so callers that parse via yargs directly (e.g. the Telegram bot) reject invalid
    // --think values instead of silently accepting them. Mirrors hive.config.
    .check(argv => {
      normalizeAndValidateThink(argv);
      return true;
    })
    // Use yargs built-in strict mode to reject unrecognized options
    // This prevents issues like #453 and #482 where unknown options are silently ignored
    .strict()
    .help('h')
    .alias('h', 'help');

  return config;
};

/**
 * Issue #2038: Normalize the parsed `--think` value into a single canonical
 * vocabulary and validate the special `adaptive` mode. Mutates `argv.think` in
 * place and throws (with `_enhanced` set so the error message is shown verbatim)
 * for invalid values or unsupported adaptive requests. Shared by solve and hive
 * so both commands fail fast identically.
 * @param {Object} argv - Parsed CLI arguments (reads/writes `think`, reads `tool`/`model`)
 */
export const normalizeAndValidateThink = argv => {
  if (!argv) return;

  if (argv.think !== undefined) {
    try {
      argv.think = normalizeThinkLevel(argv.think);
    } catch (thinkError) {
      const err = new Error(thinkError.message);
      err._enhanced = true;
      throw err;
    }
  }

  argv.think ??= 'default';
  if (argv.thinkingBudget !== undefined && ['auto', 'minimum', 'adaptive'].includes(argv.think)) {
    throw new Error(`--think ${argv.think} cannot be combined with --thinking-budget`);
  }
  if (argv.think === 'auto' && !['claude', 'codex'].includes(argv.tool || DEFAULT_TOOL)) {
    throw new Error(`--think auto is not supported by ${argv.tool}`);
  }
  if (argv.think === 'persistent' && argv.tool !== 'codex') {
    const err = new Error('--think persistent requires --tool codex.');
    err._enhanced = true;
    throw err;
  }

  // `--think adaptive` requests provider-managed adaptive thinking and must fail
  // immediately when the selected tool/model does not support it. Only
  // adaptive-only Claude models expose an adaptive mode.
  if (argv.think === ADAPTIVE_THINK_LEVEL || (argv.think === 'auto' && argv.tool === 'claude')) {
    const tool = argv.tool || DEFAULT_TOOL;
    const resolvedModel = resolvePromptModelForTool(tool, argv.model);
    const adaptiveSupported = tool === 'claude' && supportsAdaptiveThinking(resolvedModel);
    if (!adaptiveSupported) {
      const err = new Error(`--think ${argv.think} is not supported by ${tool}${resolvedModel ? ` model "${resolvedModel}"` : ''}. ` + 'Adaptive thinking is only available on adaptive-only Claude models (Opus 4.7+, Fable 5, Mythos 5, Sonnet 5). ' + 'Use an explicit level instead (off, minimal, low, medium, high, xhigh, ultra, max).');
      err._enhanced = true;
      throw err;
    }
  }
};

// Parse CLI arguments through the shared Lino adapter; retain the factory parameter for callers.
export const parseArguments = async (_yargs = getLinoYargsFactory(), hideBinFn = hideBin) => {
  const rawArgs = normalizeRouting(normalizeCliArgs(hideBinFn(process.argv)));

  // Issue #1092: Detect malformed flag patterns BEFORE yargs parsing
  // This catches cases like "-- model" which yargs silently treats as positional arguments
  const malformedResult = detectMalformedFlags(rawArgs);
  if (malformedResult.malformed.length > 0) {
    const error = new Error(malformedResult.errors.join('\n'));
    error.name = 'MalformedArgumentError';
    throw error;
  }

  // Use .parse() instead of .argv to ensure .strict() mode works correctly
  // When you call yargs(args) and use .argv, strict mode doesn't trigger
  // See: https://github.com/yargs/yargs/issues - .strict() only works with .parse()

  let argv;
  // Suppress stderr output from yargs during parsing to prevent validation errors from appearing
  // This prevents "YError: Not enough arguments" from polluting stderr (issue #583)
  // Save the original stderr.write
  const originalStderrWrite = process.stderr.write;
  const stderrBuffer = [];

  // Temporarily override stderr.write to capture output
  process.stderr.write = function (chunk, encoding, callback) {
    stderrBuffer.push(chunk.toString());
    // Call the callback if provided (for compatibility)
    if (typeof encoding === 'function') {
      encoding();
    } else if (typeof callback === 'function') {
      callback();
    }
    return true;
  };

  try {
    argv = parseCliArgumentsWithLino({
      argv: ['node', 'solve', ...rawArgs],
      commandName: 'solve',
      createYargsConfig,
      positionalAliases: ['issue-url'],
    });
  } finally {
    // Always restore stderr.write
    process.stderr.write = originalStderrWrite;

    // In verbose mode, show what was captured from stderr (for debugging)
    if (global.verboseMode && stderrBuffer.length > 0) {
      const captured = stderrBuffer.join('');
      if (captured.trim()) {
        console.error('[Suppressed yargs stderr]:', captured);
      }
    }
  }

  // Post-processing: Fix model default for opencode and codex tools
  // Yargs doesn't properly handle dynamic defaults based on other arguments,
  // so we need to handle this manually after parsing
  const modelExplicitlyProvided = ['--model', '-m', '--worker-model'].some(option => hasRawOption(rawArgs, option));
  const fallbackModelExplicitlyProvided = hasRawOption(rawArgs, '--fallback-model');
  const planModelExplicitlyProvided = hasRawOption(rawArgs, '--plan-model');
  const { readConfiguredProviderModel } = await import('./tool-provider-projection.lib.mjs');
  const configuredModel = await readConfiguredProviderModel(argv.tool || DEFAULT_TOOL, { useRouter: argv.useRouter === true });
  if (configuredModel && !modelExplicitlyProvided && !argv.plan) argv.model = configuredModel;
  argv._configuredProviderModel = configuredModel;

  // Issue #2038: normalize the --think value into a single canonical vocabulary
  // (off synonyms, minimal, adaptive, percentages/fractions/0|1) and fail fast on
  // an unsupported `adaptive` request. Shared by solve and hive so both commands
  // behave identically.
  normalizeAndValidateThink(argv);

  // --plan flag expansion (Issue #1223)
  // When --plan is set, it acts as a shortcut for --plan-model opus --worker-model sonnet
  // Explicit --plan-model and --model/--worker-model values take precedence
  if (argv.tool === 'antigravity' && argv.plan) {
    argv.planModel ??= modelExplicitlyProvided ? argv.model : defaultModels.antigravity;
  } else if (argv && argv.plan) {
    if (!planModelExplicitlyProvided) {
      argv.planModel = 'opus';
    }
    if (!modelExplicitlyProvided) {
      argv.model = 'sonnet';
    }
  }

  // Normalize alias flags: legacy --skip-tool-check and --skip-claude-check behave like --skip-tool-connection-check
  if (argv) {
    // Support deprecated flags
    if (argv.skipToolCheck || argv.skipClaudeCheck) {
      argv.skipToolConnectionCheck = true;
    }
    // Support negated deprecated flag: --no-tool-check becomes --no-tool-connection-check
    if (argv.toolCheck === false) {
      argv.toolConnectionCheck = false;
    }
    // Issue #1752: new flag is the explicit user-facing switch for disabling
    // creation of separate solver-error issues. Keep the existing internal
    // disableReportIssue path as the single behavior flag.
    if (argv.disableIssueAutoCreationOnError) {
      argv.disableReportIssue = true;
    }
    const workLanguageExplicit = hasRawOption(rawArgs, '--work-language');
    const promptLanguageExplicit = hasRawOption(rawArgs, '--prompt-language');
    if (argv.promptLanguage && !workLanguageExplicit) {
      argv.workLanguage = argv.promptLanguage;
    }
    argv._workLanguageExplicit = workLanguageExplicit || promptLanguageExplicit;
  }

  // --finalize normalization
  // Issue #1383: When finalize is enabled (as boolean or number), normalize to iteration count
  // NOTE: promptEnsureAllRequirementsAreMet is NOT set here — it is only enabled during
  // the finalize cycle iterations themselves (not the first regular worker model run)
  if (argv && argv.finalize) {
    // Normalize: if passed as boolean true (flag without value), treat as 1 iteration
    if (argv.finalize === true) {
      argv.finalize = 1;
    }
  }

  // --keep-working-until-all-requirements-are-fully-done normalization
  // Issue #1883: the flag accepts a number of restarts, the keywords
  // "forever"/"unlimited"/"infinite", or no value (bare flag => default of 5).
  // We canonicalize the bare-flag / empty-string case here so downstream
  // detection (normalizeKeepWorkingLimit) sees a meaningful value. Final
  // numeric normalization happens at runtime in solve.keep-working.lib.mjs.
  {
    const keepWorkingAliases = ['--keep-working-until-all-requirements-are-fully-done', '--keep-going-until-all-requirements-are-fully-done', '--keep-working', '--keep-going'];
    const keepWorkingProvided = keepWorkingAliases.some(alias => hasRawOption(rawArgs, alias));
    if (keepWorkingProvided) {
      const current = argv.keepWorkingUntilAllRequirementsAreFullyDone;
      // Bare flag (no value) -> yargs may yield true or an empty string; treat as default count.
      if (current === true || current === '' || current === undefined || current === null) {
        argv.keepWorkingUntilAllRequirementsAreFullyDone = 5;
      } else if (typeof current === 'string') {
        argv.keepWorkingUntilAllRequirementsAreFullyDone = current.trim();
      }
    } else if (argv.keepWorkingUntilAllRequirementsAreFullyDone === undefined) {
      // Not provided: keep it disabled (do not coerce the string-type default).
      argv.keepWorkingUntilAllRequirementsAreFullyDone = undefined;
    }
  }

  // --ensure-all-sub-issues-addressed normalization (issue #2212)
  // Same value semantics as --keep-working-until-all-requirements-are-fully-done:
  // a number of restarts, the keywords "forever"/"unlimited"/"infinite", or no
  // value (bare flag => default of 5). Final numeric normalization happens at
  // runtime in solve.ensure-sub-issues.detect.lib.mjs.
  {
    const ensureSubIssuesAliases = ['--ensure-all-sub-issues-addressed', '--ensure-all-sub-issues', '--ensure-sub-issues'];
    const ensureSubIssuesProvided = ensureSubIssuesAliases.some(alias => hasRawOption(rawArgs, alias));
    if (ensureSubIssuesProvided) {
      const current = argv.ensureAllSubIssuesAddressed;
      if (current === true || current === '' || current === undefined || current === null) {
        argv.ensureAllSubIssuesAddressed = 5;
      } else if (typeof current === 'string') {
        argv.ensureAllSubIssuesAddressed = current.trim();
      }
    } else if (argv.ensureAllSubIssuesAddressed === undefined) {
      argv.ensureAllSubIssuesAddressed = undefined;
    }
  }

  // --escalate / --escalate-from / --escalate-steps normalization (issue #1885)
  // The bare `--escalate` flag is a string-typed option, so yargs yields `true`
  // (or an empty string) for a value-less flag. Canonicalize that to the default
  // range so downstream parsing in solve.escalate.lib.mjs sees a meaningful
  // value. We also validate the range/steps eagerly here so misuse fails fast at
  // config time rather than mid-solve.
  {
    const escalateProvided = hasRawOption(rawArgs, '--escalate');
    if (escalateProvided) {
      const current = argv.escalate;
      if (current === true || current === '' || current === undefined || current === null) {
        argv.escalate = getDefaultEscalationRange(argv.tool);
      } else if (typeof current === 'string') {
        argv.escalate = current.trim().toLowerCase();
      }
    } else if (argv.escalate === undefined) {
      argv.escalate = undefined;
    }
    if (typeof argv.escalateFrom === 'string') {
      argv.escalateFrom = argv.escalateFrom.trim().toLowerCase();
    }
    // Validate eagerly (throws on invalid range / from / steps). resolveEscalationConfig
    // is a no-op (returns null) when the feature is disabled.
    if (isEscalateEnabled(argv)) {
      resolveEscalationConfig(argv);
    }
  }

  // --working-session-live-progress normalization
  // When passed as --working-session-live-progress (no value), yargs gives true for string type
  // Normalize: true → "comment", validate known values
  if (argv && argv.workingSessionLiveProgress) {
    const val = argv.workingSessionLiveProgress;
    if (val === true || val === 'true') {
      argv.workingSessionLiveProgress = 'comment';
    } else if (typeof val === 'string' && !['comment', 'pr'].includes(val.toLowerCase())) {
      throw new Error(`Invalid --working-session-live-progress value: "${val}". Expected "comment" or "pr".`);
    } else if (typeof val === 'string') {
      argv.workingSessionLiveProgress = val.toLowerCase();
    }
  }

  // Validate --base-branch value (issue #1482: reject URLs and invalid git branch names)
  if (argv.baseBranch) {
    const branchValidation = validateBranchName(argv.baseBranch);
    if (!branchValidation.valid) {
      throw new Error(`Invalid --base-branch value: ${branchValidation.reason}`);
    }
  }

  if (argv.tool && !modelExplicitlyProvided && defaultModels[argv.tool]) {
    // User did not explicitly provide --model, so use the correct default for the tool
    // (Issue #1473: centralized in models/index.mjs)
    argv.model = (!argv.plan && configuredModel) || (argv.tool === 'codex' ? 'default' : defaultModels[argv.tool]);
    argv._codexUseDefault = argv.tool === 'codex' && !argv.plan;
  }

  // Escalate mode (issue #1885): when enabled and the user did not explicitly
  // pin a model, the very first regular solve session should run on the cheapest
  // tier in the plan (the range's lower bound). The restart loop in
  // solve.escalate.lib.mjs then escalates upward while unfinished work remains.
  // An explicit --model always wins (the user pinned the worker model on
  // purpose), so only override the resolved default.
  if (isEscalateEnabled(argv) && !modelExplicitlyProvided && supportsModelEscalation(argv.tool)) {
    const escalationConfig = resolveEscalationConfig(argv);
    if (escalationConfig && escalationConfig.plan.length > 0) {
      argv.model = escalationConfig.plan[0];
    }
  }

  if (argv.tool && !fallbackModelExplicitlyProvided) {
    const defaultFallbackModel = resolveDefaultFallbackModel(argv.tool, argv.model);
    argv.fallbackModel = defaultFallbackModel || undefined;
  }
  // Issue #2037 (review): remember whether the fallback model was pinned by the user.
  // An explicit --fallback-model is honoured exactly and never walked past; an
  // implicit (default) fallback is allowed to step down the full default chain on
  // repeated capacity errors. See resolveConfiguredFallbackModel().
  argv._fallbackModelExplicit = fallbackModelExplicitlyProvided;

  // Validate mutual exclusivity of --claude-file and --gitkeep-file
  // Check if both are explicitly enabled (user passed both --claude-file and --gitkeep-file)
  if (argv.claudeFile && argv.gitkeepFile) {
    // Check if they were explicitly set via command line
    const claudeFileExplicit = rawArgs.includes('--claude-file');
    const gitkeepFileExplicit = rawArgs.includes('--gitkeep-file');

    if (claudeFileExplicit && gitkeepFileExplicit) {
      throw new Error('--claude-file and --gitkeep-file are mutually exclusive. Please use only one.');
    }

    // If only one is explicit, turn off the other
    if (gitkeepFileExplicit && !claudeFileExplicit) {
      argv.claudeFile = false;
    } else if (claudeFileExplicit && !gitkeepFileExplicit) {
      argv.gitkeepFile = false;
    }
  }

  // Check for both being disabled (both --no-claude-file and --no-gitkeep-file)
  const noClaudeFile = rawArgs.includes('--no-claude-file');
  const noGitkeepFile = rawArgs.includes('--no-gitkeep-file');

  if (noClaudeFile && noGitkeepFile) {
    throw new Error('Cannot disable both --claude-file and --gitkeep-file. At least one must be enabled for PR creation.');
  }

  // If user explicitly set --no-claude-file, enable gitkeep-file
  if (noClaudeFile && !argv.gitkeepFile) {
    argv.gitkeepFile = true;
    argv.claudeFile = false;
  }

  // If user explicitly set --no-gitkeep-file, enable claude-file
  if (noGitkeepFile && !argv.claudeFile) {
    argv.claudeFile = true;
    argv.gitkeepFile = false;
  }

  argv._subSessionExplicit = hasRawOption(rawArgs, '--sub-session-size');
  return argv;
};
