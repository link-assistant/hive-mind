# Antigravity CLI observations

## Native protocol

The official Linux x64 installer reported version **1.5.25**. The build obtains a platform manifest and verifies the archive checksum before installation. `--version` writes to stdout and `--help` writes to stderr. Headless authentication with a clean home fails with a native error when no provider credential is available.

A user message on stdin takes this form, with a newline after the object.

```json
{ "event": "user", "message": { "content": "Reply with OK." } }
```

The native CLI emits `init` with a conversation ID, `step_update` with agent and tool progress, and `result` with a status, response and usage. In the Gemini fixture, each turn reported 5 input and 1 output tokens. After two turns, the last result reported 10 input and 2 output tokens. A new process with `--conversation <id>` resumed the saved history successfully. The fixture generated deterministic token counts and never made provider inference requests outside loopback.

```sh
node --test tests/antigravity-4243.test.mjs
node experiments/issue-4243/probe-local-gemini.mjs /path/to/agy
HIVE_AGY_PROBE_CUSTOM=1 node experiments/issue-4243/probe-local-gemini.mjs /path/to/agy
```

The custom model probe sent requests to `/v1beta/models/formal-ai:streamGenerateContent`. Passing a full Gemini API model URL as the model selector produced an invalid path. Using an explicit API base and a custom model ID sends the path supported by the Formal AI registry. [Formal AI routes](https://github.com/link-assistant/formal-ai/blob/19070a9a0410cb98d6b1185e1a2a9d8e21d4407f/docs/diagrams/http-routes.md).

Setting `HIVE_AGY_PROBE_ROUTER=1` constructs the canonical task environment and verifies that the admitted native process sends its request to `/api/services/gemini/v1beta/models/…:streamGenerateContent` with the scoped fixture key in `x-goog-api-key`. The request URL contains no key. Setting `HIVE_AGY_PROBE_PLANNING=none` or `screen` completed a planning turn through the same executable in both local backends.

`node experiments/issue-4243/probe-router-policy.mjs /path/to/router /path/to/agy` starts the released Router with fresh state on loopback. Router 1.30.0 and 1.31.1 returned HTTP 403 `the token has no managed-client binding` to `agy` 1.5.25 using a generic task token. A Gemini-bound fixture token received HTTP 404 because no subscription advertised the requested model. Both releases reject `antigravity` as a managed client kind, and the documented policy denies Gemini consumer OAuth. Successful production inference through Router still requires a deployment with an authorized Gemini upstream and task token. [Router 1.31.1 release](https://github.com/link-assistant/router/releases/tag/v1.31.1), [Gemini route authentication and policy](https://github.com/link-assistant/router/blob/v1.31.1/docs/use-cases/cli-gemini-cli.md), and [Router Antigravity tracking](https://github.com/link-assistant/router/issues/735).

The checksum-verified Linux binary from Router 1.31.3 reproduced both policy responses with `agy` 1.5.26 in a loopback-only network namespace. The generic token returned HTTP 403, the Gemini-bound token returned HTTP 404, and the Router still rejected `antigravity` as a managed client kind. [Router 1.31.3 prerelease](https://github.com/link-assistant/router/releases/tag/v1.31.3).

`HIVE_AGY_PROBE_ORGANIZE=1` exercises the schema-constrained organization classifier. `HIVE_AGY_PROBE_SOLVE_PLAN=1` verifies a planning turn followed by an autonomous worker turn and combined token accounting. `HIVE_AGY_PROBE_PLANNING=none HIVE_AGY_PROBE_DENY_COMMAND=1` exercises a model request to execute a command. The CLI returned a denial to the model and the command's marker file was absent.

`HIVE_AGY_PROBE_INTERACTIVE=1` uses native `agy` events to post the session notice, agent reply, and final report to a fixture GitHub CLI. The focused regression also verifies that text deltas are joined before posting and completed tool results include their output. The shared comment sender applies publication sanitization, rate limits, and comment markers.

`HIVE_AGY_PROBE_TASK_SCHEMA=1` captures the native CLI's plan, task, step, and file declarations from the loopback model request. The `manage_task` actions operate on background tasks. `update_steps` accepts an ordered checklist of up to 12 items and returns the titles and statuses in a successful `step_update`. The `write_file` event reports the destination and masks the contents. The adapter reads the bounded JSON list from a separate private file per update. A single reused file let the second write replace the first snapshot before Hive Mind read the first event. `HIVE_AGY_PROBE_PROGRESS=native` exercises the native checklist in both GitHub display modes against a fixture `gh`. `HIVE_AGY_PROBE_PROGRESS=file` exercises the fallback.

`HIVE_AGY_PROBE_GOAL=complete node experiments/issue-4243/probe-local-gemini.mjs /path/to/agy` sends `/goal` over both `--print` and duplex JSON. Antigravity 1.5.25 intercepted the first unmarked answer with a continuation prompt and stopped after the fixture's second answer carried the completion marker. Use `cancel` to reproduce a cancellation marker. Use `unmarked` to reproduce a zero exit and native success status after eleven provider responses without a completion marker. The adapter treats those two cases as unfinished. [Antigravity goal command](https://antigravity.google/docs/commands/goal).

`HIVE_AGY_PROBE_SOLVE_PLAN=1 HIVE_AGY_PROBE_SKILLS=1` additionally enables both shared skill options. The installed CLI included the `handoff` and `playwright-cli` manifests in the provider request. The Playwright skill probe requires the `@playwright/cli` package. [Antigravity skill directories](https://antigravity.google/docs/skills/).

`HIVE_AGY_PROBE_RESTART=1 node experiments/issue-4243/probe-local-gemini.mjs /path/to/agy` sends each model from the default Antigravity escalation plan through the shared restart entry point with `--use-agent-commander` requested. Before the dispatch fix, the unsupported launcher rejected the tool. With native restarts, the installed CLI completed both turns and reported usage for each model. The fixture received `gemini-3.8-flash:streamGenerateContent` and `gemini-4-neon:streamGenerateContent` requests. The automated checks cover the model ladder, invalid ranges, session count, and shared restart dispatch.

`HIVE_AGY_PROBE_FORMAL_PORT=28143` started Formal AI 0.358.1 in its persistent agent mode and verified `2 + 2 = 4` through the native API. The probe substitutes a GitHub authentication status check for the test profile and uses a loopback server with a fixture key. The first read-only planning experiment sent planner instructions and the question in one user record. Formal AI interpreted the combined message as a web search. The revised adapter puts the instructions in a workspace `AGENTS.md` and sends the question as the user record. With `HIVE_AGY_PROBE_FORMAL_PLAN=1`, both the worker and the read-only planner returned `2 + 2 = 4` in a Docker network with loopback only. The direct, Screen, and Docker Gemini fixture runs also confirmed that the native CLI included the workspace rules in the provider request. After updating the Docker build's Formal AI pin, the worker and planner both passed again using the checksum-verified 0.359.8 release binary in a loopback-only network namespace. [Formal AI 0.359.8](https://github.com/link-assistant/formal-ai/releases/tag/v0.359.8).

The official install layer also built successfully on a minimal Debian image as an unprivileged user. The resulting container reported `agy` 1.5.25 and advertised the autonomous and JSON input flags. The planning adapter completed a turn in this image with `HIVE_AGY_PROBE_PLANNING=docker` and `HIVE_MIND_DOCKER_ISOLATION_IMAGE` set to the test image. The test Docker launcher attached the container to the host network so it could reach the loopback fixture. GitHub Actions covers the full production images.

The next vendor release, `agy` 1.5.26, passed the hosted standard, Docker-in-Docker, and Coolify image checks. Its help output matched 1.5.25. With the new binary in a container restricted to loopback, the protocol probe repeated plan and solve, organization classification, scoped Router-compatible inference, interactive comments, native goal completion, checklist updates, and same-conversation resume. [Standard image](https://github.com/link-assistant/hive-mind/actions/runs/47964127309/job/147188813104), [Docker-in-Docker image](https://github.com/link-assistant/hive-mind/actions/runs/47964127309/job/147188813097), and [Coolify image](https://github.com/link-assistant/hive-mind/actions/runs/47964127309/job/147188813074).

Docker created a root-owned Antigravity state parent when it mounted the three history subdirectories into a fresh image. The unprivileged CLI then failed to write `installation_id`. The Dockerfiles now create that parent as `box`, and the image smoke test checks that it exists and is writable. Using the three mounts returned by `getDockerIsolationAuthMounts`, the installed CLI completed a new conversation in one container and resumed it in a second container. Both ran with loopback only. The provider request from the second container included the first container's prompt.

To repeat the history test, start two disposable worker containers with the same writable host directories mounted at `/home/box/.gemini/antigravity-cli/{brain,conversations,presence}`. Give the worker user access to the three directories. Run `node experiments/issue-4243/probe-local-gemini.mjs` with `HIVE_AGY_PROBE_SHARED_HISTORY=new` in the first container and the probe's reported `sessionId` as `HIVE_AGY_PROBE_SHARED_HISTORY` in the second.

## Models and session data

`agy --settings '{"modelProvider":"gemini"}' models` produced a tab-separated model table and sent no inference requests. The command needs provider access. Hive Mind retains its bundled default when the executable or credential is unavailable. The observed conversation store lives at `~/.gemini/antigravity-cli` and uses the `brain`, `conversations`, and `presence` directories.

## MCP

A temporary additional workspace supplied with `--add-dir` can register Playwright for one run. Its `.agents/mcp_config.json` is discovered by the native CLI. A test server in the additional workspace started successfully. With Playwright disabled, Hive Mind skips managed registration and configures a native tool deny for matching user or repository registrations. The native CLI can still start an independently configured MCP server at initialization. Experiments with an additional disabled registration of the same name did not prevent that startup. [MCP configuration](https://antigravity.google/docs/mcp/) and [settings schema](https://antigravity.google/schemas/v1/settings.json).

`HIVE_AGY_PROBE_PLAYWRIGHT=1` verifies the installed Playwright MCP package and Chrome with the native worker and loopback provider. A cold `npx --no-install` launch waited for the registry even with the package installed globally. The worker now prefers the installed `playwright-mcp` executable and uses offline `npx` for package resolution as a fallback. The probe opened an isolated browser and listed its blank tab. The disabled case received a native permission denial when it tried the same tool on an existing Playwright registration. Antigravity emits `state: ERROR` for this tool result, which the interactive comment handler displays as a failure.

## External verification

A Google subscription was unavailable in the development environment. In a clean home, `hive-manager auth antigravity status` surfaced the installed CLI's instruction to sign in and propagated its nonzero exit. The local protocol fixture verifies the executable, provider request format, accounting and persistence. Google subscription sign-in and subscription-specific model access require an authenticated account.

With `AGY_ADC_AUTH=true`, `agy` 1.5.25 requested account authentication in a network-disabled container even when a Gemini key and provider were configured. To exercise the Formal AI boundary against the installed CLI, run `HIVE_AGY_PROBE_FORMAL_PORT=28143 HIVE_AGY_PROBE_FORMAL_ADC=1 HIVE_AGY_PROBE_FORMAL_PLAN=1 node experiments/issue-4243/probe-local-gemini.mjs /path/to/agy`. The probe starts a local Formal AI server and sets the worker's ADC path to a missing fixture file. Both the worker and the read-only planner returned `2 + 2 = 4` after the launcher disabled ambient ADC for the Formal AI subprocess. [Google CLI authentication](https://antigravity.google/docs/install/?tab=cli).
