[![npm](https://img.shields.io/npm/v/@link-assistant/hive-mind.svg)](https://npmjs.com/@link-assistant/hive-mind)
[![License](https://img.shields.io/badge/license-Unlicense-blue.svg)](https://github.com/link-assistant/hive-mind/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/link-assistant/hive-mind?style=social)](https://github.com/link-assistant/hive-mind/stargazers)

[![Open in Gitpod](https://img.shields.io/badge/Gitpod-ready--to--code-f29718?logo=gitpod)](https://gitpod.io/#https://github.com/link-assistant/hive-mind)
[![Open in GitHub Codespaces](https://img.shields.io/badge/GitHub%20Codespaces-Open-181717?logo=github)](https://github.com/codespaces/new?hide_repo_select=true&ref=main&repo=link-assistant/hive-mind)

# Hive Mind 🧠 (languages: en • [zh](README.zh.md) • [hi](README.hi.md) • [ru](README.ru.md))

**The master mind AI that controls hive of AI.** The orchestrator AI that controls AIs. The HIVE MIND. The SWARM MIND. Use direct GitHub, GitLab and Bitbucket links in `solve`, `hive`, Telegram and X. See [Git hosting](docs/GIT-HOSTING.md) for credentials, examples and provider differences.

It is also possible to connect this AI to collective human intelligence, meaning this system can communicate with humans for requirements, expertise, feedback.

[![Universal Problem Solving Algorithm](https://github.com/user-attachments/assets/1d91e911-9ba4-456e-a00a-14cdd60d9a0a)](https://github.com/konard/problem-solving)

Inspired by [konard/problem-solving](https://github.com/konard/problem-solving)

## Why Hive Mind?

**Hive Mind is the most autonomous, cloud-ready AI issue solver that eliminates developer babysitting while maintaining human oversight on critical decisions.**

Hive Mind is a **generalist AI** (mini-AGI) capable of working on a wide range of tasks - not just programming. Almost anything that can be done with files in a repository can be automated.

| Feature                      | What It Means For You                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **No Babysitting**           | Full autonomous mode with sudo access. AI has creative freedom like a real programmer.                                                                                                         |
| **Cloud Isolation**          | Runs on dedicated VMs or Docker. Easy to restore if broken.                                                                                                                                    |
| **Full Internet + Sudo**     | AI can install packages, fetch docs, and configure the system as needed.                                                                                                                       |
| **Pre-installed Toolchain**  | 25GB+ ready: 10 language runtimes, 2 theorem provers, build tools. AI can install more if needed for task solution.                                                                            |
| **Token Efficiency**         | Routine tasks automated in code, so AI tokens focus on creative problem-solving.                                                                                                               |
| **Time Freedom**             | What previously took humans 2-8 hours, AI completes in 20-60 minutes (average working session time). Mass execution of tasks in repository is possible. "The code is written while you sleep." |
| **Scale with Orchestration** | Parallel workers feel like a team of developers. Pair Claude MAX and ChatGPT Pro ($200 each) for two independent unlimited budgets.                                                            |
| **Human Control**            | AI creates draft PRs - you decide what merges. Quality gates where they matter.                                                                                                                |
| **Any Device Programming**   | Manage AI from any device with `/solve` and `/hive` via Telegram bot. No PC, IDE, or laptop required.                                                                                          |
| **100% Open Source**         | Unlicense (public domain). Full transparency, no vendor lock-in, no restrictions on modification/rebranding/reselling and so on. Not even a need to mention authors.                           |

**Cost**: Hive Mind supports two $200/month subscriptions as full-featured "unlimited" options:

| Subscription                                                       | Pairs with `--tool` | Default model | Best for                                                |
| ------------------------------------------------------------------ | ------------------- | ------------- | ------------------------------------------------------- |
| **Anthropic Claude MAX** (~$200/month, often 50% off = $400 value) | `claude`            | Opus          | Highest creativity, strongest general code reasoning    |
| **OpenAI ChatGPT Pro** ($200/month, includes Codex)                | `codex` (default)   | Astra         | Strong deterministic refactors and fast iteration loops |

Both tools can be combined in the same hive. Workers can run different tools in parallel, and `/claude` or `/solve --tool claude` routes tasks to Claude MAX while the default routes to ChatGPT Pro. There is no requirement to pick one: either single subscription is enough to operate, and using both unlocks per-tool/model concurrency mode (#1474).

Hive Mind also supports Google's Antigravity CLI with `--tool antigravity`. Docker images include `agy`. Set `GEMINI_API_KEY` for Docker workers or sign in by running `agy` on a local worker. List available models with `hive-models --tool antigravity` and resume a run with `solve --tool antigravity --resume <session-id> <github-url>`. [Antigravity setup and verification](./docs/case-studies/issue-4243/README.md).

Hive Mind has high creativity indistinguishable from average programmers. It asks questions if requirements are unclear, and you can clarify on the go via PR comments.

Hive Mind’s Sentry error reporting is off by default. You can opt in for troubleshooting through [Sentry settings](./docs/CONFIGURATION.md#9-sentry-error-tracking).

For the project's vision and example user journeys, see [docs/VISION.md](./docs/VISION.md). For detailed features and comparisons, see [docs/FEATURES.md](./docs/FEATURES.md) and [docs/COMPARISON.md](./docs/COMPARISON.md).

[Sales and resale guide](./docs/SALES.md) · [Roadmap](./docs/ROADMAP.md) · [Crowdfunding drafts](./docs/CROWDFUNDING.md)

## ⚠️ WARNING

It is UNSAFE to run this software on your developer machine.

It is recommended to use Docker for installation (both locally and on servers). See the [Docker installation](#using-docker) section below.

This software runs supported AI tools such as Claude Code and Codex in full autonomous mode, which means they are free to execute any commands they see fit.

That means it can lead to unexpected side effects.

There is also a known issue of space leakage. So you need to make sure you are able to reinstall your virtual machine to clear space and/or any damage to the virtual machine.

### ⚠️ CRITICAL: Token and Sensitive Data Security

**THIS SOFTWARE CANNOT GUARANTEE ANY SAFETY FOR YOUR TOKENS OR OTHER SENSITIVE DATA ON THE VIRTUAL MACHINE.**

There are infinite ways to extract tokens from a virtual machine connected to the internet. This includes but is not limited to:

- **Claude MAX tokens** and/or **ChatGPT Pro (Codex) tokens** - Required for AI operations; you can run with either or both
- **GitHub tokens** - Required for repository access
- **API keys and credentials** - Any sensitive data on the system

**IMPORTANT SECURITY CONSIDERATIONS:**

- Running on a developer machine is **ABSOLUTELY UNSAFE**
- Running on a virtual machine is **LESS UNSAFE** but still has risks
- Even though your developer machine data isn't directly exposed, the VM still contains sensitive tokens
- Any token stored on an internet-connected system can potentially be compromised

**USE THIS SOFTWARE ENTIRELY AT YOUR OWN RISK AND RESPONSIBILITY.**

We strongly recommend:

- Using dedicated, isolated virtual machines
- Rotating tokens regularly
- Monitoring token usage for suspicious activity
- Never using production tokens or credentials
- Being prepared to revoke and replace all tokens used with this system

Hive Mind sanitizes recognized credentials in its maintained terminal, log, telemetry, upload, and GitHub publication paths. Publication is blocked if the scanner fails, but this does not prevent an autonomous tool from using an unrelated exfiltration path. See [Credential sanitization](./docs/CREDENTIAL-SANITIZATION.md) for the masking contract, supported formats, maintenance process, and incident-response guidance.

Docker-isolated tasks receive the operator's Claude/Codex credentials by default. `--use-router` withholds them and routes model traffic through a `hive-mind-router` sidecar instead, giving each task its own scoped token and its own request log — see [Router isolation](./docs/ROUTER.md) (experimental) and [Collecting logs](./docs/COLLECTING-LOGS.md). Optional fixed or host-relative CPU, RAM, and writable-layer limits are described in [Docker task resource limits](./docs/DOCKER.md#docker-task-resource-limits).

Minimum system requirements to run `hive.mjs`:

```
1 CPU Core
1 GB RAM
> 4 GB SWAP
50 GB disk space
```

## 🚀 Quick Start

### Global Installation

#### Using Bun (Recommended)

```bash
bun install -g @link-assistant/hive-mind
```

#### Using Node.js

```bash
npm install -g @link-assistant/hive-mind
```

### Installing Docker

If you don't have Docker installed yet, follow these steps to install Docker Engine on Ubuntu:

```bash
# Install prerequisites
sudo apt update
sudo apt install ca-certificates curl

# Add Docker's official GPG key
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# Add Docker repository
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOF

# Install Docker
sudo apt update
sudo apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Verify installation
sudo docker run hello-world
```

**For other operating systems** or detailed instructions, see the [official Docker documentation](https://docs.docker.com/engine/install/).

### Using Docker

Run [Hive Mind Manager](./docs/deployment/hive-manager.md) on a host with Docker. If the package is already installed, start at the deployment command.

```bash
mkdir -p "$HOME/.local/bin" && curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh -o "$HOME/.local/bin/hive-manager" && chmod +x "$HOME/.local/bin/hive-manager" && export PATH="$HOME/.local/bin:$PATH"
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

Open the displayed links on your own machine. Paste Claude's authorization code back into the running command. Enter the Codex code in its browser flow and the GitHub code on the [GitHub device page](https://github.com/login/device). Sign in to the services you use. See [remote deployment](./docs/deployment/hive-manager.md#profiles-and-remote-use) and [manual Docker and login commands](./docs/deployment/hive-manager-manual.md). Use [solve orchestration](docs/ORCHESTRATOR.md) to try a local sidecar with `--use-orchestrator` or run the API as the root process with `HIVE_MIND_MASTER=orchestrator`. Telegram remains the default.

```bash
# Run a command in the instance
hive-manager deploy exec -- solve https://github.com/owner/repo/issues/123

# Start the Telegram bot with a private environment file
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

**Benefits of Docker:**

- ✅ Pre-configured Ubuntu 24.04 environment
- ✅ All dependencies pre-installed
- ✅ Isolated from your host system
- ✅ Easy to run multiple instances with different GitHub accounts
- ✅ Consistent environment across different machines

The Docker image itself now registers Playwright MCP for both Claude and Codex during build, and CI verifies those registrations in the built container. If `codex mcp list` is still empty in a running container, the usual cause is not the published image itself but a mounted `/home/box/.codex` directory from the host that replaces the image's default Codex configuration.

Before `codex exec`, Hive Mind scans the issue and its comments for explicit required plugin selectors and Agent Skill names. It resolves skill providers from Codex's marketplace catalog and installs them under `/home/box/.codex/hive-mind/repositories/<owner>/<repo>`, so enablement persists across restarts without affecting other repositories. Since [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190), Docker-isolated tasks receive only the credential file and the session directories, never the whole `.codex`/`.claude` folder or `/home/box/.agents`; the global configuration is audited and trimmed to a minimal profile on every start (`--no-agent-config-auto-repair` disables repair; remaining audited findings still stop execution). An unavailable requirement stops before the AI session with the exact capability and a catalog remediation command.

See [docs/DOCKER.md](./docs/DOCKER.md) for advanced Docker usage.

#### Stopping and removing the Docker container

```bash
hive-manager deploy stop
hive-manager deploy status
hive-manager deploy disk
hive-manager deploy remove
```

### Helm Installation (Kubernetes) (Experimental)

> ⚠️ **EXPERIMENTAL:** The Helm/Kubernetes installation method is experimental and may not be fully stable.
>
> For a more reliable installation, we recommend using [Docker](#using-docker) instead.
>
> See [docs/HELM.md](./docs/HELM.md) for the full Helm installation instructions and configuration options.

### Installation on Ubuntu 24.04 server (Deprecated)

> ⚠️ **DEPRECATED:** This installation method is no longer recommended.
>
> **We now recommend using Docker for all installations**, both on developer machines and servers.
> Docker provides better isolation, easier management, and consistent environments.
>
> Please use the [Docker installation method](#using-docker) above.
> For Kubernetes deployments, see the [Helm installation](#helm-installation-kubernetes-experimental) section.
>
> The legacy bare-metal installation instructions have been moved to [docs/UBUNTU-SERVER.md](./docs/UBUNTU-SERVER.md) for reference.

### Core Operations

```bash
# Solve using maximum power
solve https://github.com/Veronika89-lang/index.html/issues/1 --attach-logs --verbose --model opus --think max

# Solve GitHub issues automatically
solve https://github.com/owner/repo/issues/123 --model sonnet

# Solve issue with PR to custom branch (manual fork mode)
solve https://github.com/owner/repo/issues/123 --base-branch develop --fork

# Continue working on existing PR
solve https://github.com/owner/repo/pull/456 --model opus

# Solve every open issue of a repository with one pull request (repository mode)
solve https://github.com/owner/repo

# Resume from Claude session when limit is reached
solve https://github.com/owner/repo/issues/123 --resume session-id

# Start hive orchestration (monitor and solve issues automatically)
hive https://github.com/owner/repo --monitor-tag "help wanted" --concurrency 3

# Monitor all issues in organization
hive https://github.com/microsoft --all-issues --max-issues 10

# Run collaborative review process
review --repo owner/repo --pr 456

# Multiple AI reviewers for consensus
./reviewers-hive.mjs --agents 3 --consensus-threshold 0.8
```

## 📋 Core Components

| Script                                      | Purpose                       | Key Features                                                             |
| ------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| `solve.mjs` (stable)                        | GitHub issue solver           | Auto fork, branch creation, PR generation, resume sessions, fork support |
| `hive.mjs` (stable)                         | AI orchestration & monitoring | Multi-repo monitoring, concurrent workers, issue queue management        |
| `review.mjs` (alpha)                        | Code review automation        | Collaborative AI reviews, automated feedback                             |
| `reviewers-hive.mjs` (alpha / experimental) | Review team management        | Multi-agent consensus, reviewer assignment                               |
| `telegram-bot.mjs` (stable)                 | Telegram bot interface        | Remote command execution, group chat support, diagnostic tools           |

## 🔧 solve Options

```bash
solve <issue-url> [options]
```

> **📦 Repository mode**: pass a repository URL instead of an issue URL and solve collects every open issue of that repository (oldest first), creates one combined issue that attaches up to 100 of them as GitHub native sub-issues (GitHub's limit per parent) and lists every one of them, including the rest, as a required closing reference, and solves that issue — so a single pull request can close all of them at once. It also turns on `--deep-analysis` and `--ensure-all-sub-issues-addressed`. Issues still attached to an earlier, closed combined issue are moved to the new one, and with `--auto-merge` the pull request is merged only once its description closes every listed issue. When no issues are open, the CLI exits successfully without creating anything; Telegram reports the no-work result directly without starting a work session. When exactly one issue is open, no combined issue is created: that issue is solved directly, as if its URL had been passed (Telegram also shows and launches the issue URL). See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#solve-options).

> **Exit codes**: `solve` exits 0 when the run made progress (a commit, push, file change, comment or PR edit across any resumed session) or its pull request was merged, and 5 when it finished without changes: it explains why in a pull request comment, keeps a draft pull request in draft and never reports 🎉 success ([#3211](https://github.com/link-assistant/hive-mind/issues/3211)). Any other nonzero code is a failure. `hive` and the Telegram bot report exit 5 as ⚠️ finished without changes, not as a failure; scripts that call `solve` directly and treat every nonzero exit as an error should accept 5 when an unchanged run is expected, or set `HIVE_MIND_SOLVE_NO_CHANGES_EXIT_CODE=0` to keep the old exit code.

**Most frequently used options:**

| Option          | Alias | Description                                                                                 | Default   |
| --------------- | ----- | ------------------------------------------------------------------------------------------- | --------- |
| `--model`       | `-m`  | AI model to use (sonnet, opus, haiku)                                                       | opus      |
| `--think`       |       | Thinking level (default, auto, minimum, off, minimal, low, medium, high, xhigh, ultra, max) | default   |
| `--base-branch` | `-b`  | Target branch for PR                                                                        | (default) |

**Other useful options:**

| Option                   | Alias | Description                                                         | Default |
| ------------------------ | ----- | ------------------------------------------------------------------- | ------- |
| `--tool`                 |       | AI tool (claude, opencode, codex, agent, qwen, gemini, antigravity) | claude  |
| `--verbose`              | `-v`  | Enable verbose logging                                              | false   |
| `--attach-logs`          |       | Attach logs to PR (⚠️ may expose sensitive data)                    | false   |
| `--auto-init-repository` |       | Auto-initialize empty repos (creates README.md)                     | false   |
| `--help`                 | `-h`  | Show all available options                                          | -       |

> **📖 Full options list**: See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#solve-options) for all available options including forking, auto-continue, watch mode, and experimental features.

## 🔧 hive Options

```bash
hive <github-url> [options]
```

**Most frequently used options:**

| Option         | Alias | Description                                                                                 | Default |
| -------------- | ----- | ------------------------------------------------------------------------------------------- | ------- |
| `--model`      | `-m`  | AI model to use (sonnet, opus, haiku)                                                       | opus    |
| `--think`      |       | Thinking level (default, auto, minimum, off, minimal, low, medium, high, xhigh, ultra, max) | default |
| `--all-issues` | `-a`  | Monitor all issues (ignore labels)                                                          | false   |
| `--once`       |       | Single run (don't monitor continuously)                                                     | false   |

**Other useful options:**

| Option                   | Alias | Description                                                         | Default |
| ------------------------ | ----- | ------------------------------------------------------------------- | ------- |
| `--tool`                 |       | AI tool (claude, opencode, codex, agent, qwen, gemini, antigravity) | claude  |
| `--concurrency`          | `-c`  | Number of parallel workers                                          | 2       |
| `--skip-issues-with-prs` | `-s`  | Skip issues with existing PRs                                       | false   |
| `--verbose`              | `-v`  | Enable verbose logging                                              | false   |
| `--attach-logs`          |       | Attach logs to PRs (⚠️ may expose sensitive data)                   | false   |
| `--help`                 | `-h`  | Show all available options                                          | -       |

> **📖 Full options list**: See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#hive-options) for all available options including project monitoring, YouTrack integration, and experimental features.

With `--once`, the final summary reports found, completed, failed, skipped and waiting issues, including PR links that caused skips. Exit 3 means no issues were processed; exit 4 means some work completed with issues still waiting; exit 1 indicates worker or discovery failures. Explicit dry runs exit 0. A successful solver exit does not establish that its PR was merged.

`--skip-issues-with-prs` skips issues with their own open PRs. A parent issue's PR belongs to the parent even when it references its sub-issues. Parents wait until their open sub-issues are closed; dependency ordering also applies when including existing PRs. When no eligible issues remain, Hive suggests `--no-skip-issues-with-prs --auto-continue` to continue existing drafts. Telegram displays no-work and partial hive runs as warnings; `--verbose` adds discovery details to the log.

## 🤖 Telegram Bot

The Hive Mind includes a Telegram bot interface (SwarmMindBot) for remote command execution.

### 🚀 Test Drive

Want to see the Hive Mind in action? Request a free demo or get faster support by messaging the developer directly on Telegram:

**[Message @drakonard on Telegram](https://t.me/drakonard)**

Follow the [demo and invitation script](./docs/SALES.md) to try a real GitHub issue with a prospective user.

### Setup

1. **Get Bot Token**
   - Talk to [@BotFather](https://t.me/BotFather) on Telegram
   - Create a new bot and get your token
   - Add the bot to your group chat and make it an admin

2. **Configure Environment**

   ```bash
   # Copy the example configuration
   cp .env.example .env

   # Edit and add your bot token
   echo "TELEGRAM_BOT_TOKEN=your_bot_token_here" >> .env

   # Optional: Restrict to specific chats
   # Get chat ID using /help command, then add:
   echo "TELEGRAM_ALLOWED_CHATS=123456789,987654321" >> .env
   ```

3. **Start the Bot**

   ```bash
   hive-telegram-bot
   ```

   **Recommended: Capture logs with tee**

   When running the bot for extended periods, it's recommended to capture logs to a file using `tee`. This ensures you can review logs later even if the terminal buffer overflows:

   ```bash
   hive-telegram-bot 2>&1 | tee -a logs/bot-$(date +%Y%m%d).log
   ```

   Or create a logs directory and start with automatic log rotation:

   ```bash
   mkdir -p logs
   hive-telegram-bot 2>&1 | tee -a "logs/bot-$(date +%Y%m%d-%H%M%S).log"
   ```

   **Experimental: live terminal watch**

   ```bash
   hive-telegram-bot --auto-start-screen-watch-message
   ```

   This opt-in flag starts a separate live terminal message for public `/solve`
   sessions. Private or unknown-visibility repositories never auto-start a
   watch message.

### Bot Commands

In a group with multiple detected Hive Mind bots, use Telegram's addressed command syntax, such as `/help@SwarmMindBot` or `/solve@SwarmMindBot <github-url>`. A group with one detected Hive Mind bot accepts both forms.

Use `/who@SwarmMindBot` to get the bot's identity and running Hive Mind version. Hive Mind uses `/who` to discover peers and tries an addressed `/version` for older peers. For custom-named bots, enable Bot-to-Bot Communication Mode in @BotFather. Group administrators or bots with Group Privacy Mode disabled can receive unaddressed probes when Bot-to-Bot Communication Mode is enabled on the receiving account. [Telegram delivery rules](https://core.telegram.org/api/bots/bot-to-bot)

Hive Mind also recognizes **Hive Mind** and **Swarm Mind** names from the group administrator list, membership updates, and visible message authors. For peers Telegram keeps hidden, set `TELEGRAM_HIVE_MIND_PEER_BOTS` (or `--peer-bots`) on the participating bots. Each Links Notation pair contains a Telegram group ID and a numeric peer bot ID, for example `((-1001234567890 987654321))`. Upgrade each participating bot to enforce addressed-only routing across the group.

Most operational commands work in **group chats only** (not in private messages with the bot). Commands that intentionally deliver private updates, such as `/terminal_watch`, may also be used in direct messages:

#### `/solve` - Solve GitHub Issues

```
/solve <github-url> [options]

Examples:
/solve https://github.com/owner/repo/issues/123 --model sonnet
/solve https://github.com/owner/repo/issues/123 --model opus --think max

Aliases:
/do and /continue are equivalent to /solve
/claude is equivalent to /solve --tool claude
/codex is equivalent to /solve --tool codex
/opencode is equivalent to /solve --tool opencode
/agent is equivalent to /solve --tool agent
/qwen is equivalent to /solve --tool qwen
/gemini is equivalent to /solve --tool gemini
/antigravity and /agy are equivalent to /solve --tool antigravity

Tool alias examples:
/codex https://github.com/owner/repo/issues/123 --model gpt-5.5
/opencode https://github.com/owner/repo/issues/123 --model big-pickle
/agent https://github.com/owner/repo/issues/123 --model kilo/nemotron-3.5-lightning-free
/gemini https://github.com/owner/repo/issues/123 --model flash
/qwen https://github.com/owner/repo/issues/123 --model qwen3-coder-plus

Free Models (with --tool agent):
/solve https://github.com/owner/repo/issues/123 --tool agent --model kilo/nemotron-3.5-lightning-free

# Route any supported agentic CLI through Formal AI
/solve https://github.com/owner/repo/issues/123 --tool agent --model formal-ai
/solve https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
/solve https://github.com/owner/repo/issues/123 --tool claude --model formal-ai
```

Current tool defaults in Hive Mind:

| Tool          | Default model                                                                 | Default reasoning behavior                                            |
| ------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `claude`      | `opus`                                                                        | Adaptive models use `auto`. Other models use a zero budget.           |
| `codex`       | latest Astra (GPT-6.3 or newer) from the active CLI (`gpt-6.3-astra` bundled) | Use advertised `auto`, otherwise the minimum (`low` on GPT-6.3 Astra) |
| `opencode`    | `big-pickle`                                                                  | No thinking hint by default                                           |
| `agent`       | `kilo/nemotron-3.5-lightning-free`                                            | No thinking hint by default                                           |
| `gemini`      | `flash`                                                                       | No thinking hint by default                                           |
| `qwen`        | `qwen3-coder-plus`                                                            | No thinking hint by default                                           |
| `antigravity` | `auto`                                                                        | Lowest available family tier or no effort flag for untiered models    |

A standalone Codex `model` setting leaves the Astra default intact. Use `--model sol` for the latest Sol or specify a version to pin it. A report based on public rates reads `💰 Cost estimation: $7.789558 (public pricing)`.

See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) for the full per-tool defaults and reasoning mappings.

Reply with `/solve` (or any alias, with options such as `/codex --think medium`)
to a message that contains GitHub issue or pull request links to start them. A
single link starts as usual. With several links, each valid link starts as its
own task, as if the command was sent once per link: every start is a reply to
the same command message, one at a time, with a random 10–15 second pause
between two starts. Links that could not be started (invalid, not found,
already running or queued, rejected by the queue) are listed in one summary
after every valid link was started. A command can also list several links
itself, for example `/solve <url-1> <url-2> --model opus`.

#### `/after` and `/enqueue` - Start a Task After Another Task

```
/after <task-link> [options]                     (reply to the awaited task's message)
/after <uuid|awaited-link> <task-link> [options]
/after [options]                                 (reply: run the same link again afterwards)
/enqueue ...                                     (same forms)
```

Both commands start exactly one task after another task has finished. The task
to wait for is found the way `/stop`, `/log` and `/watch` find a task: a session
UUID or an issue/pull request link, in the replied message or in the command.
Everything else works as in `/solve` (the link to start and its options).

- `/after` starts the task only when the awaited task **succeeds** (a run
  without changes counts as a success). When the awaited task fails, is
  cancelled or is killed, the waiting task fails too.
- `/enqueue` starts the task once the awaited task **finishes**, whatever the
  outcome.

A waiting task is listed in `/queue` under "Waiting for other tasks" and can be
stopped with `/stop` before it starts.

**`--respect-blockers` (experimental, off by default).** Add it to `/solve`,
`/claude`, `/codex` or any other solve command to respect the issue's GitHub
relations, as `/hive` does: open "blocked by" issues, open sub-issues (a
sub-issue blocks its parent) and the blockers of its ancestors. When every open
blocker is already queued or running, the task waits for them as with `/after`.
When a blocker is neither queued nor running, the task is not started.
`TELEGRAM_SOLVE_RESPECT_BLOCKERS=true` turns it on for every solve command. A
command with several links respects blockers by default and starts the
unblocked links first (`TELEGRAM_BATCH_RESPECT_BLOCKERS=false`, or
`--no-respect-blockers` for one command, turns that off).

> **📖 Free Models Guide**: See [docs/FREE_MODELS.md](./docs/FREE_MODELS.md) for comprehensive information about all free models including OpenCode Zen and Kilo Gateway providers.

> **📖 Live model list**: run `hive-manager models` (or `/models` in Telegram) to see which models are reachable right now, including ones released after this installation was published. See [docs/MODELS.md](./docs/MODELS.md).

#### `/hive` - Run Hive Orchestration

```
/hive <github-url> [options]

Examples:
/hive https://github.com/owner/repo
/hive https://github.com/owner/repo --all-issues --max-issues 10
/hive https://github.com/microsoft --all-issues --concurrency 3
```

#### `/merge` - Merge Ready Pull Requests

```
/merge <repository-url|issue-url|pull-request-url> [--auto-resolve]

Examples:
/merge https://github.com/owner/repo
/merge https://github.com/owner/repo/issues/123
/merge https://github.com/owner/repo/pull/456
```

Repository targets process PRs with the `ready` label sequentially. Issue and
pull request targets process only the linked or selected PR. You can also reply
with `/merge` to a message containing one GitHub repository, issue, or pull
request link, such as a previous `/codex ...issues/123` command.

If a target PR is not finished yet, `/merge` waits for it to become mergeable
before merging. Merge-conflict skips still work with `--auto-resolve`.

#### `/fix` - Auto-Remediate CI/CD and Dependencies

```
/fix <repository-url> (--all | --ci-cd | --update-all-dependencies) [options]

Examples:
/fix owner/repo --all
/fix owner/repo --ci-cd --tool codex --model gpt-5.5 --think max
/fix owner/repo --ci-cd --dry-run
/fix owner/repo --ci-cd --no-solve
/fix https://github.com/owner/repo --update-all-dependencies
/fix owner/repo --update-all-dependencies --dry-run
/fix owner/repo --update-all-dependencies --no-merge-dependabot-prs
/fix owner/repo --update-all-dependencies --dependabot-wait-timeout 60
```

`/fix --all` repairs CI/CD until green, updates dependencies, then repairs any CI/CD regressions. Each phase gets up to three passes. The updater runs at least once and repeats for open Dependabot PRs unless you use `--no-merge-dependabot-prs`. Add `--repeat-on-major-minor` to repeat when the default branch gained a detectable major or minor dependency upgrade. Pending CI blocks updates. Use `--dry-run` to preview or `--no-solve` to create only the next issue.

`/fix --ci-cd` detects the target repository's languages, inspects the latest
default-branch commit and its CI/CD runs, and automatically creates a CI/CD remediation issue (using the standard prompt and the templates from
[`docs/CI-CD-BEST-PRACTICES.md`](docs/CI-CD-BEST-PRACTICES.md), sorted by the detected languages). It then hands the issue off to
`/solve --development-log --deep-analysis --auto-merge`. Every option `/fix`
does not consume itself (e.g. `--tool`, `--model`, `--think`) is forwarded to
`/solve`. Use `--dry-run` to preview the issue without creating it, or
`--no-solve` to create the issue without starting `/solve`. See
[Automatic CI/CD Remediation](docs/CI-CD-BEST-PRACTICES.md#automatic-cicd-remediation)
for details.

`/fix --update-all-dependencies` runs the same flow for dependencies. It detects
the repository's languages _and_ every dependency manifest committed to the
default branch, maps both onto package ecosystems, and creates a `Task` issue
(labelled `dependencies`) listing each ecosystem with the manifests found, the
lockfiles to regenerate, and the command that actually crosses major versions
there. It then hands the issue off to
`/solve --development-log --deep-analysis --auto-merge --update-all-dependencies`.
See
[Automatic Dependency Remediation](docs/DEPENDENCY-UPDATE-BEST-PRACTICES.md#automatic-dependency-remediation)
for details. Before inspecting the repository it merges every open Dependabot
pull request without waiting for CI/CD, and the issue asks the solver to fix
every error those merges introduced. With Actions write access, it cancels intermediate
push runs and restores CI/CD on each branch’s last successful merge if later merges fail.
A pull request whose updates the default
branch already has is closed as superseded, whether it conflicts or not
([issue #3863](https://github.com/link-assistant/hive-mind/issues/3863), [issue #4061](https://github.com/link-assistant/hive-mind/issues/4061)).
A conflicting one is otherwise rebuilt with `@dependabot recreate`; one that a
ruleset keeps out because it is behind is rebased with `@dependabot rebase`;
both are merged once their required checks pass. `--dependabot-wait-timeout
<minutes>` (default 30, `0` to not wait) bounds that wait, and
`--no-merge-dependabot-prs` skips this step
([issue #3413](https://github.com/link-assistant/hive-mind/issues/3413)).
Exactly one mode is required per run: `/fix` with no mode, or with both, is
rejected.

If the full `/fix` workflow is unavailable, `/task --ci-cd <repository>` and
`/task --update-all-dependencies <repository>` run only the same
issue-generation step. They return the created issue URL; reply with
`/solve --development-log --deep-analysis --auto-merge` (adding
`--update-all-dependencies` for the dependency issue) to continue through the
normal solve workflow.

`--update-all-dependencies` enables `--report-dependencies-issues`: report shared logic, duplicated code, missing features and bugs requiring workarounds to dependency upstreams. Local workarounds may stay so the pull request can proceed. Add `--no-report-dependencies-issues` to disable reporting, or use `--report-dependencies-issues` on `/solve` or `/hive` without updating dependencies.

#### `/organize` - Classify Open Issues

```text
/organize https://github.com/owner/repository
/organize https://github.com/owner/repository --dry-run
```

`/organize` reviews every open issue and applies only existing GitHub Issue
Types and labels. It never edits issue text, closes issues, creates taxonomy,
changes code, or creates a pull request. Reply to a message containing the
repository URL, or put optional classification guidance on a new line. Apply is
the default; use `--dry-run` for a complete no-write preview. See
[Organizing open issues](docs/ORGANIZE.md) for permissions, safety, and exact
field behavior.

#### `/limits` - Show Usage Limits

```
/limits

Shows:
- CPU usage and load average
- RAM usage (used vs total)
- Disk space usage
- GitHub API rate limits
- Claude and ChatGPT subscription usage windows
- Non-zero Codex weekly limits and credits
- Solve queue status
```

**Resource scope and queue admission**

Native runs measure the host. For Docker, run the following continuously on the host from the checkout, replacing the path with the host directory mounted at `/home/box/.hive-mind` in the bot. Use a trusted directory writable by the helper and readable by the bot. Restart the helper at login or supervise it as a service.

`node src/host-metrics.mjs /path/to/state/host-metrics.json`

With hive-manager, the default host path is `~/.hive-mind/hive/host-metrics.json`. If the bot sets `HIVE_MIND_STATE_DIR`, mount the file in that directory. Set the resource options in the Docker environment file or import them with `hive-manager import-lenv`. The helper retries failed writes. Cached host readings expire one minute after collection. Docker preflight can use the host state volume when the daemon path is hidden. Linux RAM preflight also respects cgroup limits and keeps shared memory charged.

The helper publishes an atomic snapshot every ten seconds. Add `--once` for one sample or `--verbose` for probe diagnostics. The bot rejects snapshots older than a minute when refreshing its system cache. Both the queue and `/limits` use that cache.

- `HIVE_MIND_RESOURCE_SCOPE=auto` prefers host CPU and RAM and warns on Docker fallback. Set `host` to show unavailable when the probe fails or `docker` to measure the container. CPU usage samples busy time over half a second, excluding Linux I/O wait. Docker measures cgroup v2 CPU time against the smallest of CPU count, quota and effective CPU set. Five-minute load is demand in the host or Docker VM namespace. CPU PSI shows the percentage of time tasks waited for CPU over ten seconds where available. Neither diagnostic gates work.
- RAM used is total minus available. Linux uses MemAvailable. macOS multiplies free, inactive and speculative pages by the page size from vm_stat. Docker uses memory.max and memory.current less file cache. An unlimited cgroup uses the VM/namespace totals.
- `HIVE_MIND_DISK_USAGE_MODE=full` (default) measures the host state volume, using APFS Data on macOS. Pressure is used / (used + available), like df before rounding. Free percent is available / total. Reserved includes metadata or space shared with other APFS volumes.
- `isolated` adds the Docker daemon's image, writable container, local volume and build cache summary sizes from `docker system df`. Image layers are counted once across images. Writable layers are additional. Total equals that footprint plus host available space or space available at the visible Docker data root. A missing host disk probe triggers this mode with a warning. A hidden data root and missing host probe leave capacity unavailable. Mount the host state directory and run the helper to restore it.
- `HIVE_MIND_DISK_STRATEGY=enqueue` waits at or above `HIVE_MIND_DISK_THRESHOLD`. Opt into `dequeue-one-at-a-time` to allow one task across all tools while pressure persists. Even then, below `HIVE_MIND_MIN_DISK_SPACE_MB` (default 10240 MiB), including zero space, tasks wait. Solve also applies its own `--min-disk-space` preflight.

#### Docker task controls

```text
/pause <session ID or GitHub issue/PR URL> [--reason <text>]
/unpause <session ID or GitHub issue/PR URL>
/stop <session or execution UUID, repository, issue or PR URL> [--force]
/resume <session ID or GitHub issue/PR URL>
/status <session ID or GitHub issue/PR URL>
/list
```

The bot acknowledges a targeted stop immediately and reports each matching task you control. A repository URL includes its issues and PRs. Pending launches keep the request. Docker allows 3 seconds to exit by default (`HIVE_MIND_STOP_TIMEOUT_SECONDS`, maximum 60). Add `--force` to skip this wait. Only `/hive` bypasses the shared work queue.

The requester or original chat owner can control the task in its group or in a direct message with the bot. Pass a container name, session UUID, execution UUID, or URL, or reply to the task message. `/list` and the commands without a target show your matching Docker tasks.

`/pause` freezes the container and frees its CPU slot. The process, memory,
and files stay in place. `/unpause` continues the same process. `/queue` and
`/limits` show paused tasks separately, and the bot alerts you once after an
hour of pause. The bot detects manual Docker pauses and unpauses, including
after a bot restart.

Use `/stop` to release RAM and keep the container's files. `/resume` restarts
an exited task with its retained workspace and the latest recorded AI session.
The execution UUID remains usable. Resume requires the retained container and
currently excludes tasks using a router or Formal AI sidecar.

#### `/terminal_watch` - Live Session Log

```
/terminal_watch <uuid> [--size 120x25]

Examples:
/terminal_watch 4d934f71-4cdb-4b8c-b474-582116d12c12
/terminal_watch 4d934f71-4cdb-4b8c-b474-582116d12c12 --width 100 --height 20
```

You can also reply to a bot session message with `/terminal_watch`. The command
updates a separate Telegram message with the latest lines from the session log
reported by `$ --status <uuid>` and attaches the full log file when the session
finishes. Public repository logs can be watched in the chat; private or
unknown-visibility repository logs are delivered by direct message only.

#### `/help` - Get Help and Diagnostic Info

```
/help

Shows:
- Chat ID (needed for TELEGRAM_ALLOWED_CHATS)
- Chat type
- Available commands
- Usage examples
```

### Features

- ✅ **Group Chat Execution**: `/solve` and `/hive` workflows run from authorized group chats
- ✅ **Full Options Support**: All command-line options work in Telegram
- ✅ **Screen Sessions**: Commands run in detached screen sessions
- ✅ **Live Terminal Watch**: `/terminal_watch` and opt-in auto-start show live session logs
- ✅ **Chat Restrictions**: Optional whitelist of allowed chat IDs
- ✅ **Private Auth Check**: Experimental `/auth --status <gh|claude|codex>` and `/auth --login <gh|claude|codex>` for owners of allowlisted chats
- ✅ **Diagnostic Tools**: Get chat ID and configuration info

#### Live Terminal Watch

When enabled with `--auto-start-screen-watch-message`, the bot automatically starts a separate live terminal watch message for public `/solve` sessions:

- **Manual Watch**: `/terminal_watch <uuid>` or reply with `/terminal_watch`
- **Real-time Updates**: See live session log output as commands execute
- **Auto-freeze**: Message freezes when command completes
- **Log Attachment**: Full logs attached automatically when session ends
- **Security**: Auto-start is disabled for private or unknown-visibility repositories
- **Smart Updates**: Only updates when actual changes detected (rate-limited to avoid API limits)

### Security Notes

- Only works in group chats where the bot is admin
- Optional chat ID restrictions via `TELEGRAM_ALLOWED_CHATS`
- Private `/auth` is disabled unless `TELEGRAM_ALLOWED_CHATS` is set and only
  owners of listed chats can use it
- Commands run as the system user running the bot
- Set up the bot user's credentials for its enabled providers. [Headless sign-in](./docs/deployment/hive-manager.md#headless-sign-in)

## 🏆 Best Practices

Hive Mind works even better when repositories have strong CI/CD pipelines and clear issue requirements. See:

- [BEST-PRACTICES.md](./docs/BEST-PRACTICES.md) — Universal prompts, issue writing guidelines, architecture improvement, and subagent patterns
- [CI-CD-BEST-PRACTICES.md](./docs/CI-CD-BEST-PRACTICES.md) — CI/CD pipeline setup, recommended templates, and enforcement strategies
- [DEPENDENCY-UPDATE-BEST-PRACTICES.md](./docs/DEPENDENCY-UPDATE-BEST-PRACTICES.md) — updating every dependency of every ecosystem, and keeping it current

Key benefits of proper CI/CD:

- AI solvers iterate until all checks pass
- Consistent quality regardless of human/AI team composition
- File size limits ensure code is readable by both AI and humans

Ready-to-use templates are available for JavaScript, Rust, Python, Go, C#, and Java.

## 🏗️ Architecture

The Hive Mind operates on three layers:

1. **Orchestration Layer** (`hive.mjs`) - Coordinates multiple AI agents
2. **Execution Layer** (`solve.mjs`, `review.mjs`) - Performs specific tasks
3. **Human Interface Layer** - Enables human-AI collaboration

### Data Flow

#### Mode 1: Issue → Pull Request Flow

```mermaid
sequenceDiagram
    participant H as Human
    participant GH as GitHub
    participant AI as AI Agent
    participant HM as Hive Mind

    H->>GH: Creates Issue
    Note over H,GH: Primary human input

    GH->>HM: Issue Available
    HM->>AI: Assigns Issue
    AI->>GH: Analyzes Issue
    AI->>AI: Develops Solution
    AI->>GH: Creates Draft PR

    Note over H,GH: Human decision point
    GH->>H: Notifies PR Created
    H->>GH: Reviews PR

    alt Approve & Merge
        H->>GH: Merges PR
        GH->>HM: PR Merged
    else Request Changes
        H->>GH: Adds Comments
        Note over H,GH: Secondary human input
        GH->>HM: Comments Added
        HM->>AI: Process Feedback
        AI->>GH: Updates PR
    else Close PR
        H->>GH: Closes PR
        GH->>HM: PR Closed
    end
```

#### Mode 2: Pull Request → Comments Flow

```mermaid
sequenceDiagram
    participant H as Human
    participant GH as GitHub
    participant AI as AI Agent
    participant HM as Hive Mind

    Note over GH: Existing PR
    H->>GH: Adds Comment
    Note over H,GH: Primary human input

    GH->>HM: New Comment Available
    HM->>AI: Processes Comment
    AI->>GH: Analyzes Feedback
    AI->>AI: Updates Solution
    AI->>GH: Pushes Changes

    Note over H,GH: Human decision point
    GH->>H: Notifies Changes
    H->>GH: Reviews Updates

    alt Approve & Merge
        H->>GH: Merges PR
        GH->>HM: PR Merged
    else More Changes Needed
        H->>GH: Adds More Comments
        Note over H,GH: Continued human input
        GH->>HM: Comments Added
    else Close PR
        H->>GH: Closes PR
        GH->>HM: PR Closed
    end
```

📖 **For comprehensive data flow documentation including human feedback integration points, see [docs/flow.md](./docs/flow.md)**

## 📊 Usage Examples

### Automated Issue Resolution

```bash
# Solve issue (automatically forks if no write access)
solve https://github.com/owner/repo/issues/123 --model opus

# Manual fork and solve issue (works for both public and private repos)
solve https://github.com/owner/repo/issues/123 --fork --model opus

# Continue work on existing PR
solve https://github.com/owner/repo/pull/456 --verbose

# Solve with detailed logging and solution attachment
solve https://github.com/owner/repo/issues/123 --verbose --attach-logs

# Dry run to see what would happen
solve https://github.com/owner/repo/issues/123 --dry-run
```

### Multi-Repository Orchestration

```bash
# Monitor single repository with specific label
hive https://github.com/owner/repo --monitor-tag "bug" --concurrency 4

# Monitor all issues in an organization
hive https://github.com/microsoft --all-issues --max-issues 20 --once

# Monitor user repositories with high concurrency
hive https://github.com/username --all-issues --concurrency 8 --interval 120

# Skip issues that already have PRs
hive https://github.com/org/repo --skip-issues-with-prs --verbose

# Auto-cleanup temporary files
hive https://github.com/org/repo --auto-cleanup --concurrency 5
```

### Session Management

```bash
# Resume when Claude hits limit
solve https://github.com/owner/repo/issues/123 --resume 657e6db1-6eb3-4a8d

# Continue session interactively in Claude Code
(cd /tmp/gh-issue-solver-123456789 && claude --resume session-id)
```

**Killed sessions restart automatically.** With `--on-session-kill=resume` (the default),
Hive Mind retries up to five times after an OOM kill, full disk or forced kill.
Set `--session-kill-resume-attempts` or `HIVE_MIND_SESSION_KILL_RESUME_ATTEMPTS` to change the limit.
The flag takes precedence. Set the limit to zero or use `--on-session-kill=report` to stop.
With a compatible isolation backend and `$` (`start-command`) 0.33.0 or later, recovery
**re-enters the same container** to keep the clone, caches and unfinished branch.

**A bot restart never orphans in-flight work.** On startup the Telegram bot
reconciles the isolation backend's own view of still-running executions
(`$ --resume-all`): what is still alive gets its completion watcher back, what
died unsupervised is finalized and reported. See
[docs/CONFIGURATION.md](./docs/CONFIGURATION.md) for `--on-session-kill` and
`--session-kill-resume-attempts`.

### Disk Cleanup

`hive-manager cleanup` frees disk space by removing stale hive-mind temporary
directories/files (per-task clones like `/tmp/gh-issue-solver-*`, MCP config
files, log download dirs, …) while **keeping folders that belong to
currently-running tasks**, protected system paths, and any clone with
uncommitted or unpushed work. It detects active tasks from running processes and
live isolation sessions and matches clones to tasks by branch name using the
same logic as `solve` (issue → `issue-{n}-{hex}`; PR → its resolved head
branch).

```bash
# Preview: list kept folders and folders that would be deleted (deletes nothing)
hive-manager cleanup --dry-run

# Actually delete stale temp artifacts (asks for confirmation first)
hive-manager cleanup

# Delete without the confirmation prompt
hive-manager cleanup --force

# Also consider non-hive-mind temp entries (more aggressive)
hive-manager cleanup --all --dry-run

# Allow deleting /tmp/start-command (kept by default; holds isolation logs)
hive-manager cleanup --force-start-command

# Ubuntu / system cleanup (apt caches, journald logs, npm cache)
hive-manager cleanup --system --sudo

# Map live/stuck agent PIDs back to hive/start-command task sessions
hive-manager cleanup --processes

# Trace a specific non-agent PID, for example a browser child or shell
hive-manager cleanup --pid 94445

# Preview orphaned terminal-session agents that can be stopped
hive-manager cleanup --kill-orphaned-agents --dry-run

# Stop orphaned agent process trees after reviewing the preview
hive-manager cleanup --kill-orphaned-agents --force

# Disable active-task detection (only protected paths are kept)
hive-manager cleanup --no-keep-active-tasks-folders --dry-run
```

Run `hive-manager cleanup --help` for the full list of options. The command is dry-run
friendly and writes a timestamped `cleanup-*.log` for every run. Process
diagnostic output redacts common token shapes before printing command lines.

## 🔍 Monitoring & Logging

Find resume commands in logs:

```bash
grep -E '\(cd /tmp/gh-issue-solver-[0-9]+ && claude --resume [0-9a-f-]{36}\)' hive-*.log
```

## 🔧 Configuration

**Authentication:**

Sign in with `hive-manager auth github`, `hive-manager auth claude`, or `hive-manager auth codex` as the account that runs Hive Mind. [Remote sign-in and manual commands](./docs/deployment/hive-manager.md#headless-sign-in)

**OpenRouter Integration:**

Use OpenRouter to access 500+ AI models from 60+ providers with a single API key. See [docs/OPENROUTER.md](./docs/OPENROUTER.md) for setup instructions covering both Claude Code CLI and @link-assistant/agent.

**Environment Variables & Advanced Options:**

For comprehensive configuration including environment variables, timeouts, retry limits, Telegram bot settings, YouTrack integration, and all CLI options, see [docs/CONFIGURATION.md](./docs/CONFIGURATION.md).

## 🐛 Reporting Issues

### Hive Mind Issues

If you encounter issues with **Hive Mind** (this project), please report them on our GitHub Issues page:

- **Repository**: https://github.com/link-assistant/hive-mind
- **Issues**: https://github.com/link-assistant/hive-mind/issues

### Claude Code CLI Issues

If you encounter issues with the **Claude Code CLI** itself (e.g., `claude` command errors, installation problems, or CLI bugs), please report them to the official Claude Code repository:

- **Repository**: https://github.com/anthropics/claude-code
- **Issues**: https://github.com/anthropics/claude-code/issues

## 🛡️ File Size Enforcement

CI checks that the READMEs and maintained guides stay within 1,000 lines. Move detailed procedures to a linked guide when a page reaches the limit.

## Server diagnostics

See the [server runbook](./docs/SERVER-OPERATIONS.md#server-diagnostics) to inspect active sessions and task processes.

## Maintenance

See the [maintenance runbook](./docs/SERVER-OPERATIONS.md#maintenance) for Screen sessions, rebooting, cleanup and process recovery.

## 📄 License

Unlicense License - see [LICENSE](./LICENSE)

## 🤖 Contributing

This project uses AI-driven development. See [CONTRIBUTING.md](./docs/CONTRIBUTING.md) for human-AI collaboration guidelines.

## GitHub automation credentials

No setup is required for repository automation. Workflows use a GitHub App (`AUTOMATION_APP_ID` variable + `AUTOMATION_APP_PRIVATE_KEY` secret), then one optional `AUTOMATION_TOKEN`, then the built-in GitHub token. Default-token drafts dispatch checks on their head branches. Hello World matrix and integration tests use isolated orphan branches, and cleanup removes their owned resources. See [Formal AI drafts](docs/FORMAL-AI-DRAFTS.md) for permissions, checks and health reporting.
