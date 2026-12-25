# Hive Mind Docker image
# Inherits from ghcr.io/link-foundation/box, which provides all general-purpose
# development tools
# This image adds AI-specific tools (Claude CLI, OpenAI Codex, Playwright MCP, etc.)
#
# Architecture (see issue #1394, #1499, #1505 and box#79):
#   ghcr.io/link-foundation/box (pinned full image)
#     └── All general dev tools: Node.js, Bun, Deno, Python, Go, Rust, Java, PHP, etc.
#     └── Playwright browsers pre-installed (chromium, firefox, webkit, msedge, chrome)
#     └── /home/box directory owned by box user
#   hive-mind (konard/hive-mind)
#     └── Inherits Box, adds AI coding assistants and Playwright MCP
#     └── Runs as box user
#
# Box image version: pinned to a specific release for stable, reproducible builds.
# To upgrade: update the version tag below and in coolify/Dockerfile.
# Keep this in lockstep with the DinD base-image release.
# Latest Box releases: https://github.com/link-foundation/box/releases
#
# Build: docker build -t konard/hive-mind .

ARG FORMAL_AI_VERSION=0.359.10
ARG HIVE_MIND_RUST_BUILDER_IMAGE=rust:1.100-slim-bookworm
ARG HIVE_MIND_BOX_IMAGE=ghcr.io/link-foundation/box:2.10.7
ARG HIVE_MIND_DOCKER_CLI_IMAGE=docker:29.10.2-cli
# Bookworm's glibc 2.36 remains compatible with the Ubuntu 24.04 Box runtime.
FROM ${HIVE_MIND_RUST_BUILDER_IMAGE} AS formal-ai-builder
ARG FORMAL_AI_VERSION
# Formal AI 0.333.0-0.338.0 reached OpenSSL (formal-ai -> web-search ->
# web-capture -> reqwest with default features -> native-tls -> openssl-sys), so
# the builder needs pkg-config and the OpenSSL headers; rust:slim ships neither
# and the openssl-sys build script aborts the install. Reported upstream as
# link-assistant/formal-ai#988 and fixed in 0.339.0 (its Cargo.lock no longer
# contains openssl-sys), but the root causes are still open upstream
# (link-assistant/web-capture#151, link-foundation/browser-commander#77), so the
# packages stay as defense in depth: if a future release drags openssl-sys back
# in, OPENSSL_STATIC links libssl into the binary and the copy into the Ubuntu
# 24.04 runtime below stays independent of the runtime's OpenSSL soname; when
# openssl-sys is absent both are inert (see docs/case-studies/issue-2146).
RUN apt-get update --error-on=any -o Acquire::Retries=3 && \
    apt-get install -o Acquire::Retries=3 -y --no-install-recommends curl pkg-config libssl-dev && \
    rm -rf /var/lib/apt/lists/*
ENV OPENSSL_STATIC=1
COPY scripts/install-image-crate.sh /tmp/install-image-crate.sh
RUN sh /tmp/install-image-crate.sh formal-ai "${FORMAL_AI_VERSION}"

# Issue #4143: link-cli (`clink`) keeps the binary doublets copy of the bot
# state (hive-mind-state.links, transactions log on) next to the indented
# hive-mind-state.lino file. Without it the bot runs .lino-only.
FROM ${HIVE_MIND_RUST_BUILDER_IMAGE} AS link-cli-builder
ARG LINK_CLI_VERSION=3.8.0
RUN apt-get update --error-on=any -o Acquire::Retries=3 && apt-get install -o Acquire::Retries=3 -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY scripts/install-image-crate.sh /tmp/install-image-crate.sh
RUN sh /tmp/install-image-crate.sh link-cli "${LINK_CLI_VERSION}"

FROM ghcr.io/jqlang/jq:1.8.2@sha256:b9c68867e5766576263a222e91db3de422d802069c7af70440e667a95344e486 AS jq-distribution

# Box 2.10.5 retains the box#112 one-toolchain invariant and the base
# runtimes: Node.js v24.21.0, Bun 1.4.2 and stable Rust 1.98.1. Box PR #120
# repaired the Docker Hub multi-arch publishing failure reported in box#119;
# both registries now carry amd64 and arm64 manifests. Keep GHCR, Box's registry
# of record, as the reproducible source for this pin. Box #129 also adds file
# for validating downloaded attachments. Box 2.10.6 enables Docker live
# restore in the nested DinD daemon (box#131).
FROM ${HIVE_MIND_DOCKER_CLI_IMAGE} AS docker-client
FROM ${HIVE_MIND_BOX_IMAGE}
# Host-socket task isolation needs an explicitly installed client even when
# its daemon runs outside this image.
COPY --from=docker-client /usr/local/bin/docker /usr/local/bin/docker
RUN docker --version
ARG HIVE_MIND_VERSION=latest
ARG HIVE_MIND_INSTALL_SOURCE=false
ARG HIVE_MIND_BUILD_CUSTOM_CODEX=false
# Task-container prerequisite installs stay within the workspace (formal-ai#1159).
ENV FORMAL_AI_INSTALL_GRANT=workspace
# Formal AI reads issue PNG attachments with Tesseract (formal-ai#1697).
ENV FORMAL_AI_ATTACHMENT_OCR_LANGUAGES=eng+rus
USER root
COPY scripts/install-image-ubuntu.sh scripts/install-image-formal-ai-ocr.sh /tmp/
RUN sh /tmp/install-image-formal-ai-ocr.sh
USER box
# Release builds pass the exact published package version here. Bake it as the
# default child isolation image tag so a parent started via :latest still runs
# Docker-isolated tasks on the same immutable release image.
ENV HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG="${HIVE_MIND_VERSION}"

# --- Environment variables ---
# Set environment variables EARLY so they're available in subsequent RUN commands
# All paths use /home/box (shared directory owned by box:box)
ENV HOME=/home/box
ENV NVM_DIR="/home/box/.nvm"
ENV PYENV_ROOT="/home/box/.pyenv"
ENV BUN_INSTALL="/home/box/.bun"
ENV DENO_INSTALL="/home/box/.deno"
ENV CARGO_HOME="/home/box/.cargo"
ENV GOROOT="/home/box/.go"
ENV GOPATH="/home/box/.go/path"
ENV SDKMAN_DIR="/home/box/.sdkman"
ENV PERLBREW_ROOT="/home/box/.perl5"
ENV RBENV_ROOT="/home/box/.rbenv"

# Quiet, deterministic Claude Code defaults for autonomous solve runs (issue #1642)
# The two memory switches are policy, not cosmetics: a hive-mind task keeps no
# memory a reviewer cannot see, so the repository stays the only memory (issue #2178)
# The marketplace switch keeps the global config minimal: the official plugin
# marketplace must never be auto-installed into a task (issue #2190)
# The five CLASSIFIER/RECAP/NARRATION/SUGGESTION/TOOL_USE_SUMMARIES switches are
# pinned to 0 rather than left unset because Claude Code falls through to a remote
# rollout flag when they are undefined: they are auxiliary model calls nobody in an
# autonomous run reads, and they bill against the same limit as the task (issue #2236)
# Compaction is deliberately NOT disabled here — DISABLE_AUTO_COMPACT and
# DISABLE_COMPACT must never appear in this image (issue #2236)
ENV CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 \
    CLAUDE_CODE_DISABLE_ORG_MEMORY=1 \
    CLAUDE_CODE_PROMPT_CACHE_TTL=1h \
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h \
    CLAUDE_CODE_CLASSIFIER_SUMMARY=0 \
    CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES=0 \
    CLAUDE_CODE_ENABLE_NARRATION=0 \
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=0 \
    CLAUDE_CODE_ENABLE_REMOTE_RECAP=0 \
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1 \
    ENABLE_CLAUDEAI_MCP_SERVERS=false \
    CLAUDE_CODE_DISABLE_CRON=1 \
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 \
    CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
    CLAUDE_CODE_DISABLE_FAST_MODE=1 \
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 \
    CLAUDE_CODE_DISABLE_MOUSE=1 \
    CLAUDE_CODE_ENABLE_AWAY_SUMMARY=0 \
    CLAUDE_CODE_ENABLE_TASKS=1 \
    CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY=4 \
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1 \
    DISABLE_FEEDBACK_COMMAND=1

# Opam environment variables for Rocq/Coq theorem prover
ENV OPAM_SWITCH_PREFIX="/home/box/.opam/default"
ENV CAML_LD_LIBRARY_PATH="/home/box/.opam/default/lib/stublibs:/home/box/.opam/default/lib/ocaml/stublibs:/home/box/.opam/default/lib/ocaml"
ENV OCAML_TOPLEVEL_PATH="/home/box/.opam/default/lib/toplevel"

# Comprehensive PATH including all tools
# Note: Node.js path is added dynamically since NVM version may vary
# Note: ~/.local/bin is included for user-installed binaries (Claude Code and opam)
ENV PATH="/home/linuxbrew/.linuxbrew/opt/php@8.3/bin:/home/linuxbrew/.linuxbrew/opt/php@8.3/sbin:/home/linuxbrew/.linuxbrew/bin:/home/box/.pyenv/bin:/home/box/.pyenv/shims:/home/box/.rbenv/bin:/home/box/.rbenv/shims:/home/box/.swift/usr/bin:/home/box/.elan/bin:/home/box/.opam/default/bin:/home/box/.local/bin:/home/box/.cargo/bin:/home/box/.deno/bin:/home/box/.bun/bin:/home/box/.go/bin:/home/box/.go/path/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

WORKDIR /home/box

# Use bash for every subsequent RUN. nvm is sourced below and the build steps
# further down already use bash-only syntax (`&>`), which /bin/sh (dash) parses
# as "run in background, then redirect" — silently turning those guards into
# no-ops. Declaring the shell here instead of at the end of the file makes the
# steps run as they read (issue #2187).
SHELL ["/bin/bash", "-c"]

# The solver verifies downloaded attachments with file before opening them.
# Box's runtime does not guarantee this utility (issue #2687).
RUN command -v file >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 brew install file

# AI tools and the solver's printed commands need jq (issue #2846).
# The upstream image ships a static binary for each target architecture.
COPY --from=jq-distribution /jq /usr/local/bin/jq
COPY --from=jq-distribution /AUTHORS /COPYING /usr/local/share/doc/hive-mind/jq/

# --- Current Node.js and Bun (issue #2187) ---
# Box bases up to 2.4.0 installed Node.js 20 (`nvm install 20` in box's
# ubuntu/24.04/js/install.sh) plus whatever Bun was current when the base was
# built, so every derived image inherited runtimes well behind the workloads.
# Hive Mind itself declares `engines.node >= 24`, and tasks on repositories that
# need something newer used to download their own node/bun into /tmp on every
# run and leave the copy behind — a second accumulation of versions on top of
# the image's own. Reported upstream as link-foundation/box#112 and fixed in
# box 2.7.0. The current 2.10.6 base keeps one version per language. When a
# pin below differs from the base, replace the runtime and repoint the default
# before pruning superseded Node.js versions (the prune behavior is covered
# by tests/test-issue-2187-runtime-versions.mjs).
#
# The layer is kept anyway, because it is the floor rather than the source of
# the runtime. The base's versions are box's decision and can move under us in
# either direction; `engines.node` is ours. Installing here means a base bump
# can never silently drop the image below the floor, and the prune loop still
# collapses whatever the base ships to a single version. The pin wins over the
# base — a base shipping something NEWER would be pruned back to the pin — so
# when box moves, bump these ARGs to match instead of deleting the block.
#
# Pin the runtimes here (bump these ARGs like any other pin):
#   - HIVE_MIND_NODE_VERSION must stay >= the `engines.node` floor in package.json;
#     tests/test-issue-2187-runtime-versions.mjs fails the build otherwise.
#   - HIVE_MIND_BUN_VERSION is installed OVER the inherited binary, so ~/.bun keeps one
#     bun rather than accumulating versions.
#
# The nvm root is left with exactly ONE node version: the base's global npm
# packages are re-installed under the new version AT THEIR EXISTING VERSIONS
# (pinning matters — ~/.cache/ms-playwright already holds the browser builds
# matching the inherited playwright, so an unpinned upgrade would leave the CLI
# pointing at browsers the image does not have), then every other version
# directory is removed. `.node-bin`, `nvm use default` and a bare `node` then
# all resolve to the same, newest runtime (issue #2187, item A).
ARG HIVE_MIND_NODE_VERSION=26.15.1
ARG HIVE_MIND_BUN_VERSION=1.5.0
# Node >= 25 no longer bundles corepack, and the inherited copy is skipped
# by the scan below, so without this `command -v corepack` finds nothing and every git
# hook that runs the package manager through corepack (lefthook with
# `packageManager: pnpm@…`) fails with `spawnSync corepack ENOENT` (issue #4082).
# Corepack goes in before the inherited globals: its pnpm/yarn shims must not
# replace a pnpm or yarn that the base installed explicitly.
ARG HIVE_MIND_COREPACK_VERSION=0.37.0
RUN set -e && \
    . "$NVM_DIR/nvm.sh" && \
    PREVIOUS_GLOBAL_LIB="$(dirname "$(dirname "$(command -v node)")")/lib/node_modules" && \
    GLOBAL_SPECS="" && \
    for package_json in "$PREVIOUS_GLOBAL_LIB"/*/package.json "$PREVIOUS_GLOBAL_LIB"/@*/*/package.json; do \
      [ -f "$package_json" ] || continue; \
      spec="$(node -p 'const pkg = require(process.argv[1]); pkg.name + "@" + pkg.version' "$package_json")"; \
      case "$spec" in npm@*|corepack@*) continue ;; esac; \
      GLOBAL_SPECS="$GLOBAL_SPECS $spec"; \
    done && \
    echo "Inherited global npm packages to re-install:${GLOBAL_SPECS:- (none)}" && \
    nvm install "${HIVE_MIND_NODE_VERSION}" && \
    nvm alias default "${HIVE_MIND_NODE_VERSION}" && \
    nvm use default && \
    npm install -g "corepack@${HIVE_MIND_COREPACK_VERSION}" --no-fund && \
    corepack --version && \
    if [ -n "$GLOBAL_SPECS" ]; then npm install -g $GLOBAL_SPECS --no-fund; fi && \
    for version_dir in "$NVM_DIR"/versions/node/*; do \
      [ -d "$version_dir" ] || continue; \
      if [ "$(basename "$version_dir")" = "v${HIVE_MIND_NODE_VERSION}" ]; then continue; fi; \
      echo "Removing superseded node $(basename "$version_dir")"; \
      rm -rf "$version_dir"; \
    done && \
    curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 https://bun.sh/install -o /tmp/install-bun.sh && bash /tmp/install-bun.sh "bun-v${HIVE_MIND_BUN_VERSION}" && rm /tmp/install-bun.sh && \
    node --version && \
    npm --version && \
    "$BUN_INSTALL/bin/bun" --version

# Create a stable symlink to the active Node.js version's bin directory
# This allows us to add it to PATH without knowing the specific version
# `sort -V | tail -1` (not `ls | head -1`): `ls` sorts lexicographically and
# ascending, so once a second Node.js version is installed the plain listing
# picks the OLDEST one (and text-sorts "v9" above "v22"). Version-sort and take
# the last entry so /home/box/.node-bin always points at the newest node in the
# image (issue #2187).
RUN NODE_VERSION_DIR=$(ls -d /home/box/.nvm/versions/node/v* 2>/dev/null | sort -V | tail -1) && \
    if [ -n "$NODE_VERSION_DIR" ] && [ -d "$NODE_VERSION_DIR/bin" ]; then \
      ln -sf "$NODE_VERSION_DIR/bin" /home/box/.node-bin; \
    fi

ENV PATH="/home/box/.node-bin:${PATH}"

# Build with Formal AI's declared MSRV and copy only its release binary.
COPY --from=formal-ai-builder /usr/local/cargo/bin/formal-ai /usr/local/bin/formal-ai
RUN formal-ai --version
COPY --from=link-cli-builder /usr/local/cargo/bin/clink /usr/local/bin/clink
RUN clink --version

# --- Install opam binary ---
# The Box full image includes the Rocq/Coq opam switch data. Keep an explicit
# opam binary in ~/.local/bin so verification and interactive use are stable.
RUN mkdir -p /home/box/.local/bin && \
    ARCH="$(uname -m)" && \
    case "$ARCH" in \
      x86_64)  OPAM_ARCH="x86_64" ;; \
      aarch64) OPAM_ARCH="arm64" ;; \
      *)       OPAM_ARCH="$ARCH" ;; \
    esac && \
    OPAM_TAG=$(curl -fsSIL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 -o /dev/null -w '%{url_effective}' https://github.com/ocaml/opam/releases/latest | sed 's|.*/||') && \
    curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 "https://github.com/ocaml/opam/releases/download/${OPAM_TAG}/opam-${OPAM_TAG}-${OPAM_ARCH}-linux" -o /home/box/.local/bin/opam && \
    chmod +x /home/box/.local/bin/opam

# --- AI-specific packages installation ---
# These are the tools that differentiate hive-mind from the generic Box image
# Global bun packages for AI coding assistants and workflow utilities
# Every install must fail the build on error — no silent fallbacks (see issue #1505)

# Install the reviewed native adapters separately from the rolling upstream tools.
ENV HIVE_MIND_IMAGE_NATIVE_BIN=/home/box/.hive-native/bin
RUN --mount=type=bind,source=.,target=/tmp/hive-mind-source,readonly \
    codex_version=$(node -p 'require("/tmp/hive-mind-source/src/native-codex/recipe.json").version') && \
    gemini_version=$(node -p 'require("/tmp/hive-mind-source/src/native-gemini/recipe/manifest.json").version') && \
    PATH="$PATH:${HIVE_MIND_IMAGE_NATIVE_BIN}" \
    BUN_INSTALL=/home/box/.hive-native bun install --backend=copyfile -g "@openai/codex@${codex_version}" "@google/gemini-cli@${gemini_version}"
ARG START_COMMAND_VERSION=1.0.4

# Agent must search without executing binaries from its shared data directory.
# Use the architecture-matched executable supplied by the native adapter input.
RUN --mount=type=bind,source=.,target=/tmp/hive-mind-source,readonly \
    node /tmp/hive-mind-source/scripts/install-image-ripgrep.mjs \
      /home/box/.hive-native/install/global/node_modules/@openai/codex /home/box/.local/bin/rg

# Install hive-mind workflow utilities
# Release builds pass HIVE_MIND_VERSION after npm publish, so Docker installs
# the exact package version that contains the configure-claude bin.
# Note: start-command provides `$` CLI for isolation modes (--isolation screen/tmux/docker)
# The Box base image includes screen. For tmux/docker isolation, ensure they are
# available in the base image or install them separately.
# START_COMMAND_VERSION selects the tested launcher. Version 0.29.1 fixed detached docker
# `--status`/`--list` reporting a terminal status (`executed`) with the `-1`
# sentinel while the container is still running (link-foundation/start#136,
# link-assistant/hive-mind#1939); 0.29.2 (start#138 / start PR #139) records the
# docker image-preparation phase (the `docker pull`/dind boot) in the session log,
# so `$ --upload-log` no longer returns a near-empty log while a multi-GB image is
# still pulling. 0.30.1 (start#140 / start PR #141) adds explicit docker
# container cleanup policies and removes successful containers by default while
# keeping the host-side log, which Hive Mind also enforces at task completion
# for defense in depth (issue #1979). 0.30.2 (start#144) surfaces detached docker
# `OOMKilled` status and preserves abnormally-terminated container filesystems
# under the default cleanup policy — the upstream defense-in-depth half of the
# #1990 fix (the primary terminal-completion gate lives in this repo's solve).
# 0.30.3 (start#148/#149) reconciles detached Docker `OOMKilled=true` as terminal
# in upstream `--status`/`--list`, which directly covers issue #2015.
# 0.31.0 (start#154 / start PR #155) adds `--network` / `--network-alias` for the
# docker isolation backend. 0.32.0 (start#156 / start PR #157, unblocked for npm
# by start#160) makes `--network` repeatable: the first network is passed to
# `docker create` and the rest are attached with `docker network connect` before
# `docker start`, so a task could join the default bridge AND the `--internal`
# Formal AI sidecar network at launch. Hive Mind still performs that same
# additive `docker network connect` itself, inside the already-held start gate:
# the sequencing is identical, the gate is held anyway for the writable-layer
# baseline, and the in-repo attach keeps working (fail-closed) on any
# start-command version instead of silently degrading to a single network on
# pre-0.32.0 parsers (see docs/case-studies/issue-2146, issue #2146).
# 0.33.0 (start#162, #164, #165) closes the three upstream issues this repo filed
# from the issue #2189 incident: `--attach` / `--resume <uuid>` / `--resume-all`
# re-enter an existing execution — same container, same execution UUID — instead
# of forcing a fresh isolated run (start#162); `--status`/`--list` expose
# `exitReason` and `memoryExhausted`/`memoryExhaustedReason`, so a V8 heap
# self-abort (`FATAL ERROR: Reached heap limit`, exit 134/139 with `oomKilled`
# false and cgroup `oom_kill` 0) is no longer indistinguishable from a forced
# kill (start#164); and the exit markers are detected in a bounded 64 KiB log-tail
# window instead of buffering the whole log (start#165). Hive Mind consumes all
# three and keeps its own log-marker kill classification and streaming sanitizer
# as defense in depth, so behaviour degrades gracefully on an older `$` binary
# (see docs/case-studies/issue-2189, issue #2189).
# 0.34.0 persists the terminal state and post-mortem of detached Docker
# executions, so status queries stop inventing a new finish time on each read.
# 0.35.0 (start#176, filed from issue #2408) re-applies the stopped container's
# resource limits — including ones set later with `docker update` — when
# `--resume <id> -- <cmd>` commits it and starts the `-resume-N` container, so a
# resource-limited OOM recovery can stay in the same execution UUID and log
# (see src/lib/sessions/kill/resume.in-place.mjs). Its new `--on-kill-resume`
# is not used yet. 0.35.1 fixes start#178: it no longer treats the sticky
# `OOMKilled` flag as a kill when the main process exits 0-127 on its own
# (see docs/case-studies/issue-2408). 0.35.2 fixes start#180: the sticky
# flag no longer determines the exit reason for ordinary exits. It also
# samples the task cgroup OOM counters/peak (#182) and supports cancellable
# recovery delays (#181). Hive Mind consumes the counters but keeps its own
# recovery policy so deliberate solve stops and attempt budgets are honoured.
# 0.35.3 stops inferring OOM scope from process/event ratios (#185). 0.35.4 fixes
# start#187 (filed from issue #2498): an explicit `--resume` moves the previous
# attempt's memory evidence into `attemptHistory` and records the new attempt's
# start time, log byte offset and lifecycle boundary. 0.36.0 adds opt-in Docker
# resource limits and requires exit-time evidence before an OOM verdict. 0.37.0
# adds copy-free Docker command resumes, persistent task labels and faithful
# shell argument and exit-code handling. 0.37.1 observes Docker CPU limits
# applied after launch and recovers CPU penalty monitors after crashes. 0.37.2
# attributes exit 137 to recent Docker OOM events when the last cgroup sample
# misses the final kill; 0.37.3-0.37.6 only change the release pipeline.
# 0.37.7 keeps penalizedMs and lifts the CPU cap promptly when the monitor
# stops gracefully. 0.37.8 keeps the command running and exits with its own
# code when stdout/stderr is a closed pipe (start#222). 0.38.0 gives executions
# a stable identity (refuses a reused explicit `--session-id`, exports
# START_EXECUTION_ID/START_SESSION_NAME/START_ATTEMPT, adds aliases and
# continuation chains; start#229-#231). Hive Mind passes `--session`, not
# `--session-id`, so the refusal does not affect its launches.
# The source mount excludes node_modules. Probe the installed manager and its sanitizer.
COPY --chmod=0755 scripts/docker-hive-source.sh /usr/local/bin/hive-source
RUN --mount=type=bind,source=.,target=/tmp/hive-mind-source,readonly \
    if [ "${HIVE_MIND_INSTALL_SOURCE}" = "true" ]; then \
      HIVE_MIND_BUILD_CUSTOM_CODEX="${HIVE_MIND_BUILD_CUSTOM_CODEX}" bash /tmp/hive-mind-source/scripts/install-image-package.sh /tmp/hive-mind-source; \
    else \
      bun install --backend=copyfile -g "@link-assistant/hive-mind@${HIVE_MIND_VERSION}"; \
    fi && \
    if [ "${HIVE_MIND_VERSION}" != "latest" ]; then \
      test "$(hive --version)" = "${HIVE_MIND_VERSION}"; \
    fi && \
    bun install --backend=copyfile -g @link-assistant/claude-profiles && \
    bun install --backend=copyfile -g "start-command@${START_COMMAND_VERSION}" && \
    bash /tmp/hive-mind-source/src/hive-manager/task/apply-start-command-fixes.sh "$BUN_INSTALL/install/global/node_modules/start-command" && \
    bun /tmp/hive-mind-source/experiments/issue-4271/start-command-list.mjs "$BUN_INSTALL/install/global/node_modules/start-command" "$(hive-source)/hive-manager/task/repair-records.mjs" && \
    bun install --backend=copyfile -g gh-setup-git-identity@0.10.5 && \
    bun install --backend=copyfile -g gh-pull-all && \
    bun install --backend=copyfile -g gh-load-issue && \
    bun install --backend=copyfile -g gh-load-pull-request && \
    bun install --backend=copyfile -g gh-upload-log@latest

# Resolve upstream CLI releases again for each CI publication attempt.
# Claude's native installer provides the binary used by explicit `claude update`.
ENV DISABLE_AUTOUPDATER=1
ARG HIVE_MIND_AGENTIC_CLI_REFRESH=local
ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_CLI_VERSION=0.180.0
ARG QWEN_CODE_VERSION=0.31.1
ARG GEMINI_CLI_VERSION=0.74.1
ARG OPENCODE_VERSION=2.6.7
ARG COPILOT_CLI_VERSION=1.0.129
ARG AGENT_CLI_VERSION=0.30.0
ENV HIVE_MIND_CLAUDE_CODE_VERSION="${CLAUDE_CODE_VERSION}" \
    HIVE_MIND_CODEX_CLI_VERSION="${CODEX_CLI_VERSION}" \
    HIVE_MIND_COPILOT_CLI_VERSION="${COPILOT_CLI_VERSION}" \
    HIVE_MIND_GEMINI_CLI_VERSION="${GEMINI_CLI_VERSION}" \
    HIVE_MIND_QWEN_CODE_VERSION="${QWEN_CODE_VERSION}" \
    HIVE_MIND_OPENCODE_VERSION="${OPENCODE_VERSION}" \
    HIVE_MIND_AGENT_CLI_VERSION="${AGENT_CLI_VERSION}"
RUN printf 'Installing agentic CLIs (%s)\n' "$HIVE_MIND_AGENTIC_CLI_REFRESH" && \
    curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 https://claude.ai/install.sh -o /tmp/claude-code-install.sh && \
    bash /tmp/claude-code-install.sh "${CLAUDE_CODE_VERSION}" && \
    rm /tmp/claude-code-install.sh && \
    bun install --backend=copyfile -g "@openai/codex@${CODEX_CLI_VERSION}" "@qwen-code/qwen-code@${QWEN_CODE_VERSION}" \
      "@google/gemini-cli@${GEMINI_CLI_VERSION}" "@github/copilot@${COPILOT_CLI_VERSION}" "@link-assistant/agent@${AGENT_CLI_VERSION}" && \
    bun install --backend=copyfile --trust -g "@opencode/cli@${OPENCODE_VERSION}"
RUN --network=none --mount=type=bind,source=.,target=/tmp/hive-mind-source,readonly \
    node /tmp/hive-mind-source/experiments/issue-4271/opencode-native.mjs "$BUN_INSTALL/bin/opencode"

# Google's native installer verifies its platform-specific release checksum.
# The session parent must belong to box before Docker mounts its children.
RUN curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 https://antigravity.google/cli/install.sh -o /tmp/install-antigravity.sh && \
    bash /tmp/install-antigravity.sh --dir /home/box/.local/bin && \
    rm /tmp/install-antigravity.sh && \
    install -d -m 0700 /home/box/.gemini/antigravity-cli && \
    agy --version && agy --help 2>&1 | grep -q -- '--input-format'

# Verify and activate the adapters from the installed Hive Mind package.
RUN --network=none node "$(hive-source)/install-native-gemini.mjs" "$HIVE_MIND_IMAGE_NATIVE_BIN/gemini"
RUN --network=none if [ "${HIVE_MIND_BUILD_CUSTOM_CODEX}" = "true" ]; then \
      HIVE_MIND_NATIVE_CODEX_DEBUG=1 node "$(hive-source)/install-native-codex.mjs" "$HIVE_MIND_IMAGE_NATIVE_BIN/codex"; \
    fi
COPY --chmod=0755 scripts/image-agentic-cli.sh /home/box/.local/bin/codex
COPY --chmod=0755 scripts/image-agentic-cli.sh /home/box/.local/bin/gemini
COPY --chmod=0755 scripts/image-agentic-cli.sh /home/box/.local/bin/opencode

# --- Playwright MCP Setup ---
# Box 2.1.1 pre-installs Playwright browsers and @playwright/test.
# The MCP and Agent Skill packages expose separate executable names.
# Issue #2190: @playwright/cli ships the optional `playwright-cli` Agent Skill
# deployed per task by --playwright-skill (default stays Playwright MCP only).
RUN npm install -g @playwright/mcp@latest @playwright/cli@latest --no-fund

# Resolve the browser with Box's pinned Playwright, independently of MCP's revision.
RUN chromium="$(node -p "require('$(npm root -g)/@playwright/test').chromium.executablePath()")" && \
    test -x "$chromium" && ln -s "$chromium" /home/box/.local/bin/hive-mind-chromium

# Verify the Playwright CLI fallback, the locally installed MCP package, and
# the skill --playwright-skill copies into a task. The skill is checked by path:
# `playwright-cli --help` prints its `Agent skill:` hint only when CLAUDECODE or
# COPILOT_CLI is set, so that line is not a build-time signal (issue #2190).
RUN playwright --version && \
    npx --no-install @playwright/mcp --help | grep -q -- '--headless' && \
    test -f "$(npm root -g)/@playwright/cli/skills/playwright-cli/SKILL.md"

# Configure Playwright MCP for Claude CLI — fail the build if registration fails (issue #1514)
RUN if command -v claude &>/dev/null; then \
      claude mcp add playwright -s user -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080 --executable-path /home/box/.local/bin/hive-mind-chromium; \
    fi

# Configure Playwright MCP for Codex CLI with the same server settings
# Discard build-time arg0 helpers before Codex tries to rename lower-layer directories.
RUN if command -v codex &>/dev/null; then \
      rm -rf -- "$HOME/.codex/tmp/arg0-linux" && \
      codex mcp add playwright -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080 --executable-path /home/box/.local/bin/hive-mind-chromium && \
      rm -rf -- "$HOME/.codex/tmp/arg0-linux"; \
    fi

# Issue #2190: keep the global Codex configuration minimal. Codex syncs the
# "openai-curated-remote" plugin catalog (Superpowers and friends) into
# ~/.codex/plugins/cache on every start unless features.remote_plugin is false;
# those skills force approval gates and multiply token usage in autonomous runs.
# Issue #3785: remote_plugin=false alone makes Codex 0.164+ clone the whole
# curated marketplace into ~/.codex/.tmp/plugins on every model start; only
# plugins=false stops it. Task scopes that select plugins re-enable it privately.
# features.apps (default on) attaches the hosted ChatGPT connectors MCP server
# to every start; apps=false keeps the global baseline Playwright-only.
RUN if command -v codex &>/dev/null; then \
      mkdir -p "$HOME/.codex" && touch "$HOME/.codex/config.toml" && \
      if grep -q '^\[features\]' "$HOME/.codex/config.toml"; then \
        sed -i 's/^\[features\]$/[features]\nremote_plugin = false\nplugins = false\napps = false/' "$HOME/.codex/config.toml"; \
      else \
        printf '\n[features]\nremote_plugin = false\nplugins = false\napps = false\n' >> "$HOME/.codex/config.toml"; \
      fi && \
      grep -q '^remote_plugin = false' "$HOME/.codex/config.toml" && grep -q '^plugins = false' "$HOME/.codex/config.toml" && grep -q '^apps = false' "$HOME/.codex/config.toml" && cat "$HOME/.codex/config.toml"; \
    fi

# Fail the image build if MCP registration is merely present but unavailable.
RUN if command -v claude >/dev/null 2>&1; then \
      CLAUDE_MCP_OUTPUT="$(claude mcp list 2>&1)" && \
      echo "$CLAUDE_MCP_OUTPUT" && \
      echo "$CLAUDE_MCP_OUTPUT" | grep -Eiq 'playwright.*(connected|enabled)' && \
      ! echo "$CLAUDE_MCP_OUTPUT" | grep -Eiq 'playwright.*(pending|disabled|failed|error|disconnected|not[-_[:space:]]+connected|unavailable|timed[-_[:space:]]+out|(^|[^[:alnum:]_-])timeout($|[^[:alnum:]_-]))'; \
    fi && \
    if command -v codex >/dev/null 2>&1; then \
      CODEX_MCP_OUTPUT="$(codex mcp list 2>&1)" && \
      echo "$CODEX_MCP_OUTPUT" && \
      echo "$CODEX_MCP_OUTPUT" | grep -Eiq 'playwright.*(connected|enabled)' && \
      ! echo "$CODEX_MCP_OUTPUT" | grep -Eiq 'playwright.*(pending|disabled|failed|error|disconnected|not[-_[:space:]]+connected|unavailable|timed[-_[:space:]]+out|(^|[^[:alnum:]_-])timeout($|[^[:alnum:]_-]))' && \
      rm -rf -- "$HOME/.codex/tmp/arg0-linux"; \
    fi

# A connected MCP server can still fail on first navigation. Gate publication on a real page load.
RUN --mount=type=bind,source=scripts/verify-playwright-mcp.mjs,target=/tmp/verify-playwright-mcp.mjs,readonly \
    timeout -k 5s 90s node /tmp/verify-playwright-mcp.mjs && rm -rf -- "$HOME/.codex/tmp/arg0-linux"

# --- Disable noisy/unused Claude Code features and tools (issue #1627, issue #1642) ---
COPY --chmod=0755 src/hive-manager/cli.sh /usr/local/bin/hive-manager

# Autonomous headless hive-mind runs never benefit from tools that wait for
# human interaction (AskUserQuestion, EnterPlanMode) or that register local
# session cron jobs (CronCreate/List/Delete) or create worktrees
# (EnterWorktree/ExitWorktree) or fire mobile notifications
# (PushNotification) or kick off remote agent triggers (RemoteTrigger)
# or create notebook cells (NotebookEdit) or monitor processes (Monitor) or
# self-schedule wakeups (ScheduleWakeup). Pre-seed the user-scope
# ~/.claude/settings.json disallowedTools list so that even interactive
# claude sessions in this image do not surface them.
# The three claude.ai OAuth connectors (Gmail/Google Drive/Google Calendar)
# cannot be removed via `claude mcp remove` because they are not registered
# under user/local/project scope; solve.mjs filters them at run time using
# --strict-mcp-config --mcp-config <temp-file>.
#
# Every image requires the installed configuration command and verifies its result.
RUN mkdir -p /home/box/.claude && \
    command -v hive-manager >/dev/null && \
    hive-manager configure-claude --settings-path /home/box/.claude/settings.json && \
    hive-manager configure-claude --settings-path /home/box/.claude/settings.json --verify

# Box sources its shell profile before starting tasks. Load the dispatchers
# first even when Bun's installer prepended its package binaries in that profile.
RUN echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"

# Required installed-package baseline through Box's task startup, without network access.
RUN --network=none HIVE_MIND_AGENT_RUNTIME_DEBUG=1 HIVE_MIND_BUILD_CUSTOM_CODEX="${HIVE_MIND_BUILD_CUSTOM_CODEX}" /usr/local/bin/entrypoint.sh node "$(hive-source)/verify-agent-runtime.mjs" --verify-image-versions

# Managed deployments use the XDG config for Git with and without the override.
RUN rm -f /home/box/.gitconfig

CMD ["/bin/bash"]
