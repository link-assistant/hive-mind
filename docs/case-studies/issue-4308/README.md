# Autonomous workers and usage reports

[Issue #4308](https://github.com/link-assistant/hive-mind/issues/4308) and [PR #4310](https://github.com/link-assistant/hive-mind/pull/4310)

## Incident record

```text
2026-12-15T01:28Z /queue classified work:
[{"tool":"antigravity","pid":5832,"pids":[5832],"ancestorPids":[5832,1],"screenSessionName":null}]
antigravity (pending: 0, processing: 1)
Antigravity quota unavailable (sign-in required)
Error: not signed in
```

The host became unreachable. PID 5832's argv and purpose remain unknown. The classifier accepted bare agy and ignored PPID. The new classifier excludes administrative commands, bare agy and orphaned vendor trees. A live tracked session still counts independently. Both Telegram commands and admission read getQueueWorkSnapshot. Dispatch maps used to count abandoned entries indefinitely. Terminal entries now expire immediately and timestamped launches expire after five minutes. This grace period only covers handoff. Registry and process evidence continue counting long tasks. With verbose logging, inspect classified processes and Work counts for source, state, PID, PPID, startTicks (Linux ticks since boot) or registry/dispatch startTime. Null means unavailable. Neither record needs the prompt, environment, URL or screen name. See queue-work-accounting-4021.test.mjs.

The previous visibility filter required quota or recent authentication. This hid signed-out accounts and printed no remedy. issue-4277-telegram-limits.test.mjs covers signed-out, expired, missing, temporary and live meters without exposing stale plans. Use `agy login --no-browser` after provisioning persistent state. The separate deployment mount change is outside this repository.

## Autonomous configuration matrix

These are solve launch paths. A dash means no dedicated switch is supported by this integration for that feature. The cleanup guard applies to **every** column including dashes. See [auxiliary call audit](../issue-2236/README.md), agent-memory-policy, claude-quiet-config and codex-capability-preflight in src.

| CLI         | Single task / TUI off                                  | Daemon or server                 | Auto-update                 | Telemetry         | Cron                     | Memory extraction                                                  | Plugin sync                                                                  | Compaction                     |
| ----------- | ------------------------------------------------------ | -------------------------------- | --------------------------- | ----------------- | ------------------------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------ |
| Claude      | print / stream-json                                    | —                                | DISABLE_AUTOUPDATER         | DISABLE_TELEMETRY | CLAUDE_CODE_DISABLE_CRON | CLAUDE_CODE_DISABLE_AUTO_MEMORY and CLAUDE_CODE_DISABLE_ORG_MEMORY | CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL and cloud sync settings | window and percentage          |
| Codex       | exec --json                                            | features.daemon_auto_start=false | —                           | —                 | —                        | features.memories=false and external_agent_memory_import=false     | features.remote_plugin=false, keep required plugins                          | model_auto_compact_token_limit |
| Agent       | piped prompt or stream-json                            | —                                | —                           | —                 | —                        | —                                                                  | —                                                                            | vendor                         |
| OpenCode    | run --format json                                      | native --standalone              | OPENCODE_DISABLE_AUTOUPDATE | —                 | —                        | —                                                                  | —                                                                            | vendor                         |
| Qwen        | --prompt --yolo                                        | —                                | —                           | —                 | —                        | autoMemory, managed memory and dream disabled                      | —                                                                            | model window fraction          |
| Gemini      | piped prompt and JSON output                           | —                                | —                           | —                 | —                        | autoMemory disabled, save_memory excluded                          | —                                                                            | model window fraction          |
| Antigravity | stream-json or --print, fail closed on unsupported CLI | —                                | AGY_CLI_DISABLE_AUTO_UPDATE | —                 | —                        | —                                                                  | —                                                                            | vendor                         |

All seven set PAGER, GH_PAGER and GIT_PAGER to cat, GH_PROMPT_DISABLED=1 and GIT_TERMINAL_PROMPT=0. Linux cleanup signals only processes carrying a fresh per-execution owner marker, even after reparenting. It runs on return or exception, sends TERM and checks again after 250 ms for KILL. See autonomous-task-4308.test.mjs. This cannot guarantee cleanup after a supervisor SIGKILL, across an unreadable procfs or if a child strips the marker. Use task container teardown for those cases. Verbose output reports unsupported platforms and cleanup activity. No planning, subagent or task duration limit was added.

## Solution Draft Log

The solve default is 150k. Explicit default delegates to vendor settings subject to tier safeguards. Claude uses CLAUDE_CODE_AUTO_COMPACT_WINDOW and CLAUDE_AUTOCOMPACT_PCT_OVERRIDE. Their product divided by 100 is approximate. Codex uses a token threshold. Percentages use the applicable model or tier window. The old formatter lost the applied configuration and missed compactions without debug stderr. The report now separates requested, configured and observed values. Unknown means the runner lacked evidence.

Codex checks successful /responses/compact diagnostics and streams the current thread's plain JSONL rollout. It excludes earlier turns on resume, compares compacted and context_compacted counts and avoids adding overlapping sources. Input excludes cache reads. Rollout deltas must reconcile to all turn totals. Otherwise rows are estimated and totals come from turns. Missing, compressed or unreadable history without diagnostics produces a partial notice. See compaction-4308.test.mjs and test-codex-support.mjs.

## Validation observations

- `Expected --session resume command, got: cat /tmp/opencode_prompt_1797377508868_5544.txt | opencode --standalone run --format json --session session-open-1666 --model opencode/grok-code` was a false negative. Updated the obsolete test to require standalone mode and resume together.
- `Estimated from codex.rollout boundaries (per-session token deltas unavailable)` appeared even for complete fixtures because the initial zero baseline was missing. Fixed and covered with one and two boundaries. The estimate test initially expected rounding in the opposite direction. Actual `1. ~6 input tokens, 3 output tokens` and `2. ~5 input tokens, 4 output tokens` preserve the 11/7 totals. Corrected the assertion.
- `Hive Mind requires @link-assistant/agent >= 0.26.1` is the expected negative fixture for simulated version 0.25.7. The guard passed.
- `npm warn install-scripts .npmrc allow-scripts setting is being ignored because package.json declares its own allowScripts field` reflects npm configuration precedence. Local dependency setup used --ignore-scripts. A local editing helper emitted `SyntaxWarning: "\`" is an invalid escape sequence` while generating Markdown fences. The generated JavaScript passed formatting and rendering checks.
- [Checks and release](https://github.com/link-assistant/hive-mind/actions/runs/49675044080/job/153009079452) lines 4249–4277 reported `Dependency freshness failed: 28 stale, 0 unresolved.` The initial push run 49675002047 reported the same at line 4276 and `Pipeline failed. Failing jobs: detect-changes` at line 4990. Refreshed six image pins in each of three Dockerfiles and ten allowed lockfile updates. The exceptions for native recipes and Router remain unchanged. GitHub CLI intermittently returned `Post "https://api.github.com/graphql": EOF` and a signed log download returned `EOF`. Retrying and reading job logs directly recovered the failure details.
- A quoted diagnostic such as `context_window=1 auto_compact_token_limit=2` inside a JSON message could overwrite real Codex diagnostics. The parser now separates protocol events from text diagnostics. test-codex-support.mjs covers the false positive. Incomplete rollouts cannot certify exact splits.
- Gemini and Qwen now expose the applied fractional thresholds when the settings write succeeds. Their uncapped vendor defaults are 0.5 and 0.85 respectively. pricing-tier-2771.test.mjs checks the settings.

### Source suite follow-up

[Run 49675522457](https://github.com/link-assistant/hive-mind/actions/runs/49675522457/job/153012474385) listed three failures at job log lines 28174–28178. All three files passed together after the following fixes.

- Lines 12770–12771 showed `opencode run --format json --session session-open-1666 --model opencode/grok-code`. The earlier local result depended on the installed CLI. test-codex-support.mjs now explicitly tests both classic and standalone v2 commands.
- Line 18557 reported `executeCodexCommand receives exactly the environment verified by prompt-input`. Pager and worker ownership settings were introduced too late. The solve task now owns the preflight and execution together. The original exact equality assertion in test-issue-2094-codex-curated-loader-boundary.mjs passes unchanged.
- Line 19749 reported `Dockerfile should pin Copilot 1.0.126`. Updated the Copilot and Qwen expectations in test-issue-2187-current-dependency-pins.mjs alongside the freshness updates.

[Run 49679457760](https://github.com/link-assistant/hive-mind/actions/runs/49679457760/job/153038240880) passed the source suite and then reported `Dependency freshness failed: 2 stale, 0 unresolved.` at final recheck lines 423–425. The registry advertised agent-commander 0.19.0 after the initial check. Updated the declaration and lockfile. The first download returned `404 Not Found - GET https://registry.npmjs.org/agent-commander/-/agent-commander-0.19.0.tgz`. A fresh download matched the registry SHA-512 digest. Clean installation and test-agent-commander-option.mjs passed.

[Run 49683676503](https://github.com/link-assistant/hive-mind/actions/runs/49683676503/job/153041179531) lines 2410–2413 showed `10.1%curl: (56) Recv failure: Connection reset by peer` and `error: Failed to download bun`. The Docker task control check retried only the installer script download. GitHub rejected an immediate rerun because the workflow was still active. The check now retries the installer up to three times and retains its exact version assertion. A shell fixture that failed the first install recovered on the second attempt. The earlier `Error: Invalid GitHub URL format` at line 1178 is the expected negative execution log test.
