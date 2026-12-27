# Docker Support for Hive Mind (languages: en • [zh](DOCKER.zh.md) • [hi](DOCKER.hi.md) • [ru](DOCKER.ru.md))

This document explains how to run Hive Mind in Docker containers.

## Quick Start

### Option 1: Using Pre-built Image from Docker Hub (Recommended)

Use [Hive Mind Manager](./deployment/hive-manager.md) for deployment and package-based or standalone installation. Complete the provider prompts in your own browser. See the [manual Docker and login commands](./deployment/hive-manager-manual.md) for direct CLI alternatives.

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex

hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

Use [solve orchestration](ORCHESTRATOR.md) to try a local sidecar with `--use-orchestrator` or run the API as the root process with `HIVE_MIND_MASTER=orchestrator`. Telegram remains the default.

For `hive-telegram-bot --isolation docker` in the plain image, start Docker on the
host and add `-v /var/run/docker.sock:/var/run/docker.sock` to the bot container.
The bot user needs permission to access the socket. Run `docker version` as that
user inside the bot container and confirm it reports a Server section. To use a
nested daemon, run the [Docker-in-Docker image](#option-3-docker-in-docker-image)
with its default entrypoint and pass `hive-telegram-bot --isolation docker` as the
container command.

Isolated tasks also need a Git identity. For a manual deployment, create a
dedicated Git directory on the Docker host and set `user.name` and `user.email`
in its `config` file. Give the image's `box` user write access to the directory
and use these options when creating or recreating the bot container.

```bash
--mount type=bind,source=/root/.hive-mind/git,target=/home/box/.config/git
--env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
```

Copy any saved `gitconfig` into that directory and reuse it on redeploy.
`hive-manager` uses the same directory layout. Tasks use a private copy when
the launcher has a readable `~/.gitconfig`, a custom Git config file, or an XDG
Git directory that Docker cannot mount. Changes to a private copy stay in the
task. Keep the bot's credential and tool storage on host binds or Docker
volumes so the daemon can mount the same data into tasks.

### Option 2: Building Locally

```bash
# Build the production image
docker build -t hive-mind:local .

# Run the image
docker run -it hive-mind:local
```

The plain, DinD and Coolify Dockerfiles accept `--build-arg` overrides for the
Box base (`HIVE_MIND_BOX_IMAGE`), Rust builder (`HIVE_MIND_RUST_BUILDER_IMAGE`),
and the Claude, Codex, Gemini, Qwen, OpenCode, Agent and start-command versions
(`CLAUDE_CODE_VERSION`, `CODEX_CLI_VERSION`, `GEMINI_CLI_VERSION`,
`QWEN_CODE_VERSION`, `OPENCODE_VERSION`, `AGENT_CLI_VERSION`,
`START_COMMAND_VERSION`). The plain and Coolify builds also accept
`HIVE_MIND_DOCKER_CLI_IMAGE`. Images run the stock `@openai/codex` release
pinned by `CODEX_CLI_VERSION`. Hive Mind's custom Codex adapter is built and
installed only with `--build-arg HIVE_MIND_BUILD_CUSTOM_CODEX=true`
([issue #4248](./case-studies/issue-4248/README.md)). The Gemini storage
adapter still targets the exact upstream version specified by its native build
recipe, so update and verify that adapter before changing `GEMINI_CLI_VERSION`.

The PR dependency freshness check verifies the default pins and the public
bundled Codex, Gemini, Qwen and OpenCode Zen model lists. Account-specific
model availability is discovered at runtime.

### Option 3: Docker-in-Docker Image

Use `konard/hive-mind-dind:latest` when the agent must run Docker commands,
Docker Compose, or Testcontainers inside the Hive Mind container.

```bash
# Pull the Docker-in-Docker image
docker pull konard/hive-mind-dind:latest

# Default runtime: privileged container starts an inner dockerd
docker run --rm --privileged -it konard/hive-mind-dind:latest bash

# Inside the container, verify nested Docker
docker info
docker run hello-world
```

The image defaults the inner Docker daemon to
`DIND_STORAGE_DRIVER=fuse-overlayfs`. This is a **copy-on-write** driver, so the
multi-gigabyte Hive Mind images cost roughly their real size once on disk —
unlike `vfs`, which copies every layer in full and inflated the on-disk
footprint to many times the image size, overflowing the disk with
`failed to register layer: no space left on device`
([issue #1914](https://github.com/link-assistant/hive-mind/issues/1914)).
`fuse-overlayfs` also works overlay-on-overlay (the compatibility that `vfs` was
originally chosen for), and the image already ships the `fuse-overlayfs` binary;
Hive Mind launches the DinD container with `--privileged`, so `/dev/fuse` is
available. Overrides:

- `-e DIND_STORAGE_DRIVER=overlay2` — faster on hosts that support nested
  overlay mounts, but can fail on overlay-backed hosts;
- `-e DIND_STORAGE_DRIVER=vfs` — last-resort compatibility only; uses many times
  the disk and is the configuration that caused issue #1914.

> **Already-running container on the old `vfs` image?** Add
> `-e DIND_STORAGE_DRIVER=fuse-overlayfs` to the bot container's `docker run`
> and recreate it — no rebuild required.

On shared hosts, prefer a Sysbox runtime when it is available:

```bash
docker run --rm --runtime=sysbox-runc -it konard/hive-mind-dind:latest bash
```

The DinD image is published separately from `konard/hive-mind:latest` so users
who do not need nested Docker keep the existing lower-privilege image.

### Option 4: Persistent Formal AI Service

All Hive Mind runtime images include the pinned `formal-ai` wrapper. The separate `Dockerfile.formal-ai` extends the root `konard/hive-mind-dind` Telegram image and runs:

```bash
formal-ai serve --agent-mode --host 0.0.0.0 --port 8080
```

The repository Compose file provides the complete topology:

```bash
docker compose build
docker compose up -d formal-ai
docker compose run --rm hive-mind-solver \
  https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
```

The service and its Docker network are both named `link-assistant-formal-ai`, and the named `formal-ai-memory` volume persists `/home/box/.formal-ai` across restarts. The solver receives:

```text
HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080
```

Hive Mind forwards that endpoint into every `--isolation docker` task. For the Compose hostname `link-assistant-formal-ai`, the root container resolves the outer-network address immediately before launch and gives the nested task the resulting routable IP. Custom external hostnames remain unchanged, preserving DNS, virtual-host routing, and HTTPS certificate verification. In custom nested-Docker deployments, attach the service and root container to a shared routable network. `start-command` 0.31.0 can select a network at launch ([start#154](https://github.com/link-foundation/start/issues/154)), but `docker run --network` _replaces_ the default bridge, which would cut a task off from GitHub, so Hive Mind attaches nested task containers with `docker network connect` after they are created (see the next section); unusual network policies may still require setting the variable to an address routable from nested task containers.

For a manual deployment:

```bash
docker network create link-assistant-formal-ai
docker volume create formal-ai-memory

docker build -f Dockerfile.formal-ai -t hive-mind-formal-ai:local .
docker run -d --privileged --restart unless-stopped \
  --name formal-ai \
  --network link-assistant-formal-ai \
  --network-alias link-assistant-formal-ai \
  -v formal-ai-memory:/home/box/.formal-ai \
  hive-mind-formal-ai:local

docker run --rm --network link-assistant-formal-ai \
  -e HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080 \
  konard/hive-mind:latest \
  solve ISSUE_URL --tool agent --model formal-ai
```

#### On-demand Formal AI sidecar (default for the bot)

The Compose service above keeps Formal AI running permanently. A bot host that
only occasionally answers `--model formal-ai` does not need that, so Hive Mind
manages the container itself: the first Formal AI task starts it, and the last
one to finish stops it again.

```text
task container ──docker network connect──▶ hive-mind-formal-ai (internal)
                                              └── hive-mind-formal-ai container
                                                    └── hive-mind-formal-ai-memory volume
```

- The sidecar runs as `hive-mind-formal-ai` on the internal network of the same
  name, with the alias `link-assistant-formal-ai`. `--internal` means the
  network has no egress, and no port is published, so the model is reachable
  from attached task containers and from nowhere else.
- Each task holds a lease keyed on its session id (which is also its container
  name). Leases are re-derived from Docker on every reconcile, so a task that
  crashes cannot pin the container forever, and a task that is still being
  created keeps its lease for a one-hour launch window.
- Task containers are attached with `docker network connect` inside the same
  gate that starts the sidecar, and receive the sidecar's address (not the DNS
  alias) as `HIVE_MIND_FORMAL_AI_BASE_URL`.
- If the sidecar cannot start or the attach fails, the task is stopped instead
  of continuing on a different model
  ([issue #2146](https://github.com/link-assistant/hive-mind/issues/2146)).
- Memory lives in the `hive-mind-formal-ai-memory` volume, which is never
  removed — not when the container stops, not when the image changes.
- Before every start, a one-off container running as `box` (1001:1001) checks
  that it can write the memory volume. Only if it cannot is the volume
  `chown -R`-ed (as root) back to `box`, and the bot log records
  `[formal-ai] memory volume was owned by <uid:gid>; fixed`. A healthy volume
  is never chowned
  ([issue #3583](https://github.com/link-assistant/hive-mind/issues/3583)).
- Once `/health` answers, the first lines of the sidecar's stdout are read. A
  `logging_failure` record becomes a warning in the bot log and in the solve
  log of every task served by that sidecar: `Formal AI cannot write its logs or
memory (…): dialogs of this session will not be kept`.
- Before the sidecar container is removed (idle stop, replacing a stopped
  container, `/unload`), `docker logs --timestamps` is saved to
  `formal-ai-sidecar-<start time>.log` in the bot log directory
  (`HIVE_MIND_LOG_DIR`, default `~/.hive-mind/logs`). The newest
  `HIVE_MIND_FORMAL_AI_SIDECAR_LOG_KEEP` files are kept (default 50; `0` turns
  archiving off).

While no lease is held, the sidecar image is refreshed by pulling
`HIVE_MIND_FORMAL_AI_UPDATE_TAG` and comparing digests. A new digest is adopted
only through the Formal AI persisted-memory upgrade contract
([formal-ai#982](https://github.com/link-assistant/formal-ai/issues/982)):
`memory upgrade-status` preflight, `memory migrate` with a byte-exact backup and
a receipt, then a boot of the new image whose `/health` must report the memory
as compatible. Any failure after the migration restores the backup named in the
receipt and keeps the previous image. Installed agentic CLIs and operational
utilities (`claude-profiles`, `gh-setup-git-identity`, `gh-pull-all`,
`gh-load-issue`, `gh-load-pull-request`, `gh-upload-log`) are refreshed on the
same idle condition. The environment variables for both are documented in
[Configuration](CONFIGURATION.md#41-docker-isolation-settings).

#### Updating task images and their CLIs

Releases rebuild the plain and DinD images with the current stable CLI packages
and publish both the release tag and `latest`. Updating tools inside the bot
container updates that installation. Each new task starts from the task image
selected by the deployment and checks its own CLI before running.

Run `hive-manager deploy update` with the same profile or options used to deploy
the bot. It pulls the deployment image and any separately configured task tag,
then recreates the bot so new tasks use the refreshed image. Use
`hive-manager deploy prepare` to pre-pull those images during staging. For a
custom image, publish the rebuilt task tag before updating the deployment. In
managed DinD deployments, the launcher also refreshes a nested copy when its
image ID differs from the one prepared on the host.

To rebuild a custom DinD task tag from this checkout, supply the Hive Mind
package release that supports this image recipe and a fresh CLI build argument:

```bash
docker build -f Dockerfile.dind \
  --build-arg HIVE_MIND_VERSION="$HIVE_MIND_VERSION" \
  --build-arg HIVE_MIND_AGENTIC_CLI_REFRESH="$(date +%s)" \
  -t "$TASK_IMAGE" .
docker push "$TASK_IMAGE"
hive-manager deploy --variant dind --task-image "$TASK_IMAGE" update
```

To pin the tools to the versions in a particular image, deploy its release
tag or digest and set `HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE=0`. Set
`HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE` to freeze selected CLIs instead. An
explicit empty value clears the exclusion list. A single `solve` or `/task`
can use `--no-tool-update` to skip its launch-time CLI check.

#### Host-image passthrough (avoid re-downloading multi-GB images)

When the bot runs with `--isolation docker` inside a release DinD image, each
task is launched as a _nested_
`docker run konard/hive-mind-dind:<release-tag> ...`. Release images bake
`HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` from the published `HIVE_MIND_VERSION`,
so even a parent container started as `konard/hive-mind-dind:latest` uses the
same immutable release tag for child containers. That nested `docker run` talks
to the **inner** dockerd, whose image store starts **empty** (the deploy wipes
`/var/lib/docker` before
`docker commit`). Docker then reports `Unable to find image '…' locally` and
pulls a fresh copy — and the Hive Mind images are multiple gigabytes, so the
first isolated task can spend a very long time (or run out of disk)
re-downloading an image the **host already has**. See
[issue #1914](https://github.com/link-assistant/hive-mind/issues/1914) and
[#1879](https://github.com/link-assistant/hive-mind/issues/1879).

The base image (`ghcr.io/link-foundation/box-dind`) can seed the inner daemon
from the host
automatically — **host-image passthrough** — but only when the host Docker
socket is bind-mounted into the container. **Without the socket mount,
passthrough is a silent no-op** and the inner daemon stays empty. Mount it and
set the allowlist:

```bash
docker run -dit --privileged --name hive-mind --restart unless-stopped \
  # ... your usual credential mounts ...
  -v /var/run/docker.sock:/var/run/host-docker.sock:ro \
  -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind" \
  konard/hive-mind-dind:latest bash -l -c 'bash /home/box/start-bot.sh'
```

Passthrough is controlled by these environment variables (honored by `box-dind`):

| Variable                           | Default                     | Purpose                                                                                   |
| ---------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------- |
| `DIND_HOST_PASSTHROUGH`            | `public`                    | `off`, `public` (copy only images with a public-registry digest), or `all`.               |
| `DIND_HOST_DOCKER_SOCK`            | `/var/run/host-docker.sock` | Where the host socket is mounted inside the container. Hive Mind reads the same variable. |
| `DIND_HOST_PASSTHROUGH_IMAGES`     | _(empty = any)_             | Space-separated image-name allowlist, e.g. `konard/hive-mind konard/hive-mind-dind`.      |
| `DIND_HOST_PASSTHROUGH_REGISTRIES` | _(empty)_                   | Optional registry allowlist for `public` mode.                                            |

In the default `public` mode, only images that carry a digest from a public
registry are copied, so the host copy must be a pulled/pushed image (a locally
`docker build`-only image without a `RepoDigest` will be skipped — push it first
or use `all`).

For release deployments, make sure the host also has the exact child tag before
the final bot container starts. Pulling only `:latest` is not enough once the
release image has pinned `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG`:

```bash
TAG="$(docker image inspect konard/hive-mind-dind:latest \
  --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | sed -n 's/^HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG=//p' \
  | tail -1)"
docker pull "konard/hive-mind-dind:${TAG:-latest}"
```

`hive-manager deploy` does this automatically for `--variant dind` with
`--docker-socket`: it pins tasks to the release tag when that tag is the same
image as the deployment, pulls it during `prepare`/`apply`, and passes the full
reference both as `HIVE_MIND_DOCKER_ISOLATION_IMAGE` and as the
`DIND_HOST_PASSTHROUGH_IMAGES` allowlist. See
[hive-manager](./deployment/hive-manager.md) and
[issue #4144](https://github.com/link-assistant/hive-mind/issues/4144).

**Startup preflight.** When `--isolation docker` is enabled, the bot probes the
inner daemon at startup and logs the result, so a misconfiguration surfaces
immediately instead of as a surprise pull mid-task:

- ✅ image already present → isolated tasks reuse it (no pull);
- ⚠️ socket **not** mounted → it tells you to add the socket mount + allowlist;
- ⚠️ socket mounted but image still absent → it tells you to check the
  passthrough mode/allowlist/digest;
- ⚠️ inner daemon on the `vfs` storage driver → it tells you to switch to
  `fuse-overlayfs` (the disk-amplification root cause of issue #1914);
- ⚠️ low free space on the Docker data root with the image still absent → it
  warns that the impending pull may run out of disk.

Run the bot with `--verbose` (or `TELEGRAM_BOT_VERBOSE=true`) for the underlying
`docker image inspect` traces.

**Task container retention.** When a Docker-isolated task reaches a terminal
state, Hive Mind removes the task container after a successful run so its
writable layer is reclaimed while the host-side start-command log remains
available. Failed runs are kept by default for investigation, and the Telegram
completion message includes inspect and cleanup commands. Override the policy
with `HIVE_MIND_KEEP_TASK_CONTAINER=always|on-failure|never` (default:
`on-failure`).

#### Docker task resource limits

Managed Docker tasks default to 61.8034% of RAM. Percentage limits use the smallest known machine, Docker engine and visible ancestor capacity. Each limit is a ceiling. Leave aggregate admission checks enabled because concurrent tasks can exhaust the machine together.

Set `TELEGRAM_CONTAINER_MEMORY_INITIAL_PERCENT`, `TELEGRAM_CONTAINER_MEMORY_FLOOR_PERCENT` (minimum 50), and `TELEGRAM_CONTAINER_MEMORY_STEP_PERCENT` (default 2) to tune automatic recovery after a confirmed OOM. Set `TELEGRAM_CONTAINER_MEMORY_ADAPTIVE=false` to disable reductions. Explicit limits stay fixed. To restore the previous static policy use `--container-memory 25%` or `TELEGRAM_CONTAINER_MEMORY=25%`. Inspect task policies and effective byte limits with `hive-manager tasks health`.
CPU and disk limits are optional; override the memory cap as needed:

```bash
hive-telegram-bot --isolation docker \
  --container-cpu 50% \
  --container-memory 2GiB \
  --container-disk 20GB
```

The equivalent environment variables are `TELEGRAM_CONTAINER_CPU`,
`TELEGRAM_CONTAINER_MEMORY`, and `TELEGRAM_CONTAINER_DISK`. A CPU value is a
fixed core count such as `1.5`, or a percentage of the host's logical CPUs.
Memory and disk accept decimal units (`MB`, `GB`, `TB`), binary units (`MiB`,
`GiB`, `TiB`), or percentages. Memory percentages use total host RAM; disk
percentages use the space available on the filesystem at task launch.

No limit is inferred: omitting a setting preserves the existing unlimited
behavior. Docker applies CPU and RAM limits while the task is held behind its
start gate, before the task command runs. Docker storage quotas are not portable
across storage drivers, so Hive Mind enforces the disk setting against the
container's writable layer on each session-monitor tick (30 seconds by default).
When usage exceeds the limit, the container is stopped and the completion
message reports the measured usage and configured limit. The Docker daemon must
have the relevant CPU and memory cgroup controllers delegated; if Docker cannot
apply a requested kernel limit, Hive Mind keeps the start gate closed, removes
or stops the container where possible, and reports the launch failure instead
of silently running the task unlimited.

**CPU penalty (issue #2801).** A Docker task that keeps all of its CPUs busy
for a long time is capped, then released once it calms down. This is on by
default for `--isolation docker`. The "CPUs it may use" are the Docker host's
CPUs (`docker info` NCPU, re-read every 5 minutes so a resized VM is picked up),
or its `--container-cpu` limit when that is lower.

1. If the task averages at least 95% of those CPUs for 15 minutes, the session
   monitor runs `docker update --cpus 2` on its container.
2. Once the task has averaged below 65% of the cap for 15 minutes (1.3 cores
   for a 2-CPU cap: each CPU at 65%, the issue's 32.5% + 32.5% of the total), the cap is lifted. It is
   restored to the `--container-cpu` limit, or to the host CPU count when
   there is no limit.
3. Observation then starts again from scratch. Another 15 minutes on all CPUs
   caps the task again.

```bash
hive-telegram-bot --isolation docker \
  --container-cpu-penalty-cpus 2 \
  --container-cpu-penalty-trigger 95% \
  --container-cpu-penalty-trigger-window 15m \
  --container-cpu-penalty-release 65% \
  --container-cpu-penalty-release-window 15m
```

`--no-container-cpu-penalty` (`TELEGRAM_CONTAINER_CPU_PENALTY=false`) turns it
off. The other options map to `TELEGRAM_CONTAINER_CPU_PENALTY_CPUS`, `_TRIGGER`,
`_TRIGGER_WINDOW`, `_RELEASE` and `_RELEASE_WINDOW`. Windows accept `ms`, `s`,
`m` or `h`; a bare number means minutes. Usage is sampled with one
`docker stats --no-stream` call per monitor tick. A window only counts once its
samples cover all of it, so a bot restart cannot penalize a task on a few fresh
samples. The penalty state survives bot restarts. A container resumed with a
penalty cap still in place is watched as penalized, so the cap is lifted later.
A task that was capped shows a `🐢 CPU penalty` section in its completion
message.

The bundled start-command also provides opt-in CPU penalties through
`$ --cpu-penalty*` with the same options and defaults. Hive Mind does not pass
it: the bot's own monitor works with every start-command version and reports a
penalty in the completion message. Do not enable both penalties for the same
container, because they would fight over its CPU cap. See the
[issue #2801 case study](case-studies/issue-2801/README.md) for both checked
against a real Docker daemon.

**Manual fallback.** To seed an already-running container immediately (or when
you cannot change the deployment), copy the host image into the inner daemon:

```bash
IMAGE="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE || true)"
TAG="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG || true)"
node scripts/preload-dind-isolation-image.mjs \
  --container hive-mind --image "${IMAGE:-konard/hive-mind-dind:${TAG:-latest}}"
```

This streams `docker save … | docker exec -i <container> docker load` so the
tarball never touches disk, and is a no-op if the inner daemon already has the
image. Once the image is present, start-command's native Docker backend reuses
it automatically (Docker's default "missing" pull policy — it pulls only when
the image is absent, so there is no re-download).

### Option 4: Development Mode (Gitpod-style)

For development purposes, the legacy `Dockerfile` provides a Gitpod-compatible environment:

```bash
# Build the development image
docker build -t hive-mind-dev .

# Run with credential mounts
docker run --rm -it \
    -v ~/.config/gh:/home/box/.persisted-configs/gh:ro \
    -v ~/.local/share/claude-profiles:/home/box/.persisted-configs/claude:ro \
    -v ~/.config/claude-code:/home/box/.persisted-configs/claude-code:ro \
    -v "$(pwd)/output:/home/box/output" \
    hive-mind-dev
```

## Authentication

Start the instance before signing in. Each command uses that instance’s persistent state. Open the displayed URL in your browser. Paste Claude’s authorization code back into the command and enter the other providers’ displayed codes in your browser.

```bash
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

For SSH, profiles, or login without the manager, see the [sign-in guide](./deployment/hive-manager.md#headless-sign-in) and the [manual commands](./deployment/hive-manager-manual.md#sign-in-on-the-host-or-in-the-container).

## Router isolation (experimental)

Mounting credentials into a container gives the agent inside the credential itself. `--use-router` is the alternative: the subscription stays in a single `hive-mind-router` sidecar on an internal Docker network, and each task container is given only a short-lived token scoped to itself, plus a request log of its own.

For GitLab and Bitbucket, `--use-router` routes model requests and keeps AI subscriptions in the sidecar. Git and API calls go directly to the host with a dedicated credential. Configure [hosting credentials](GIT-HOSTING.md) on the Docker launcher. The GitHub interception and proxy policies below apply only to GitHub tasks.

```bash
solve https://github.com/owner/repo/issues/42 --isolation docker --use-router
```

Nothing changes without the flag. See [Router isolation](./ROUTER.md) for the design, the configuration, and the limits of the experimental state, and [Collecting logs](./COLLECTING-LOGS.md) for reading the resulting audit trail.

## Playwright MCP State in Docker

The image build now registers Playwright MCP for both Claude and Codex:

- `claude mcp add playwright -s user -- ...`
- `codex mcp add playwright -- ...`

The CI workflow also builds the Docker image and verifies that:

- `playwright --version` works as a CLI fallback;
- `npx --no-install @playwright/mcp --help` works without reinstalling the MCP package;
- `claude mcp list` reports the Playwright server as connected/enabled, not pending or unavailable;
- `codex mcp list` reports the Playwright server as connected/enabled, not pending or unavailable.

If you still reproduce `codex mcp list` showing `No MCP servers configured yet` in a running container, the most likely root cause is a mounted `/home/box/.codex` directory from the host. In this image `HOME=/home/box`, so mounting `/home/box/.codex` replaces the image-baked Codex config, including any preconfigured MCP entries.

That means:

- the published image can be correct,
- the runtime container can still show Codex as unconfigured,
- and the difference is caused by persisted host state overriding the container defaults.

To confirm that quickly, compare these two cases:

```bash
# Fresh container without host-mounted Codex state
docker run --rm -it konard/hive-mind:latest bash -lc 'codex mcp list'

# Container with persisted Codex state from host
docker run --rm -it \
  -v /root/.hive-mind/codex:/home/box/.codex \
  konard/hive-mind:latest \
  bash -lc 'codex mcp list'
```

If the first command shows `playwright` and the second does not, the host-mounted Codex directory is the source of the mismatch.

## Prerequisites

1. **Docker:** Install Docker Desktop or Docker Engine (version 20.10 or higher)
2. **Internet Connection:** Required for pulling images and authentication

## Directory Structure

```
.
├── Dockerfile                    # Production image based on ghcr.io/link-foundation/box
├── Dockerfile.dind               # Docker-in-Docker image based on ghcr.io/link-foundation/box-dind
├── experiments/
│   └── solve-dockerize/
│       └── Dockerfile            # Legacy Gitpod-compatible image (archived)
├── scripts/
│   └── verify-docker-image.sh    # Docker image verification script
└── docs/
    └── DOCKER.md                 # This file
```

## Advanced Usage

### Running with Persistent Storage

Use `hive-manager deploy` to preserve authentication and work between container restarts. The manager initializes the host state directory (`~/.hive-mind` by default) and maps its contents to the official app paths. The Docker images set `HOME=/home/box`.

```bash
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy doctor
```

| Host entry under the configured state directory | Root container path                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------- |
| `claude`, `claude.json`                         | `~/.claude`, `~/.claude.json`                                           |
| `codex`                                         | `~/.codex`                                                              |
| `gemini`                                        | `~/.gemini`                                                             |
| `antigravity`, `antigravity-config`             | `~/.gemini/antigravity-cli`, `~/.config/antigravity`                    |
| `qwen`                                          | `~/.qwen`                                                               |
| `agent`, `agent-config`                         | `~/.local/share/link-assistant-agent`, `~/.config/link-assistant-agent` |
| `opencode`, `opencode-config`                   | `~/.local/share/opencode`, `~/.config/opencode`                         |
| `agents`, `gh`, `git`                           | `~/.agents`, `~/.config/gh`, `~/.config/git`                            |
| `hive`, `start-command`, `start-logs`           | `~/.hive-mind`, `~/.start-command`, `/tmp/start-command/logs`           |

The Codex app folder holds these files and directories.

- `/home/box/.codex/.hive-mind-auth/auth.json` (shared credentials, used by `/home/box/.codex/auth.json`)
- `/home/box/.codex/.hive-mind-sqlite/` (`CODEX_SQLITE_HOME`, operator and Router sidecar)
- `/home/box/.codex/.hive-mind-sqlite-forks/<session>/` (parent baseline and private task copy, see [storage and recovery](CODEX-SQLITE.md))
- `/home/box/.codex/.hive-mind-audit/<session>/` (per-task audit output)
- `/home/box/.codex/config.toml`
- `/home/box/.codex/sessions/`, `archived_sessions/`, `thread-writer-locks/` and `rollout-migrations/`
- `/home/box/.codex/hive-mind/repositories/<owner>/<repo>/` (repository-scoped capability working state, rebuilt before each task)

To preserve SQLite history from a legacy deployment, stop all Codex processes, including tasks and the Router, before moving the legacy `codex-sqlite` directory and its contents from the Hive Mind state volume to `.hive-mind-sqlite` in the Codex volume. Move the whole directory while the destination is absent. If the destination already contains a database, keep both volumes and reconcile them before replacing either one. In the upgraded root container, run the following command as the container user before starting Codex again. It updates indexed paths for sessions created in the former task home.

```bash
node "$(dirname "$(readlink -f "$(command -v hive)")")/codex-state/migrate-rollout-paths.mjs"
```

Keep the root `~/.agents` directory free of user-level skills. Task capabilities declared by the repository are resolved in a private scope.

### What a `--isolation docker` task receives (issue #2190)

Every task starts with a private tool configuration. Hive Mind copies sanitized provider settings and selected credentials before the task starts. Provider environment variables are passed by name, and copied files are written through stdin with private permissions. Plugins, skills, hooks, global instructions and extra MCP servers stay outside that projection. A task’s config changes disappear with its container.

| Tool               | Shared state mounts in direct mode                                                                                                                                                              | Disposable provider configuration                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Claude             | Canonical OAuth credential directory and `projects/` and `sessions/`                                                                                                                            | Provider settings and relevant `~/.claude.json` fields, including API-key authentication without OAuth                          |
| Codex              | `.hive-mind-auth/`, `.hive-mind-sqlite-forks/<session>/work/`, `.hive-mind-audit/<session>/`, `sessions/`, `archived_sessions/`, `thread-writer-locks/`, `rollout-migrations/` under `~/.codex` | Sanitized `config.toml` and the environment keys named by its providers                                                         |
| Gemini and Qwen    | Independently selected Gemini native auth and history directories                                                                                                                               | Sanitized settings, OAuth files when native auth is unselected, and provider variables from the root environment or tool `.env` |
| Antigravity        | `brain/`, `conversations/`, `presence/` under `~/.gemini/antigravity-cli`                                                                                                                       | OAuth token, `credential-user-scope`, and sanitized provider configuration via `--settings`                                     |
| Agent and OpenCode | App data under `~/.local/share`, with `noexec` tmpfs masks over executable and plugin directories                                                                                               | Sanitized XDG provider settings and referenced credential files                                                                 |

Git identity and GitHub access are configured independently of the AI tool. `--use-router` supplies the task’s scoped Router credential and withholds direct provider settings and credentials. Routed Codex tasks use private SQLite copies and retain their session and audit mounts, with Codex memory disabled. Codex shares its credential directory with the Router sidecar so root, task and sidecar can use atomic replacement and the stock `auth.lock` and `auth.json.lock` locks. [Codex credential and session behavior](./case-studies/issue-4248/README.md) [Router authentication](./ROUTER.md)

The images install OpenCode 2.x from `@opencode/cli`. OpenCode imports the legacy `auth.json` once and writes credentials and sessions to its native `~/.local/share/opencode/opencode.db`. Stop OpenCode tasks and back up that app directory before upgrading the root and task images together. Use `opencode auth login` or a provider API key to configure authentication. Docker tasks reject the old `OPENCODE_AUTH_CONTENT` override because it can overwrite unrelated credentials on 1.x. [OpenCode 2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) [Credential overwrite issue](https://github.com/anomalyco/opencode/issues/46128)

OpenCode shares native data while each Hive Mind run uses a private server with scheduled automations disabled. The provider projection accepts both `provider` and `providers` settings and copies referenced credentials into task-private files. Use `opencode.json` or `opencode.jsonc` for direct native launches. If your root profile uses both the old `config.json` and an `opencode.json` file, consolidate the provider settings into the latter before upgrading. [OpenCode legacy configuration issue](https://github.com/anomalyco/opencode/issues/70569)

For Claude, `CLAUDE_CONFIG_DIR` selects the source of `projects/` and `sessions/`. The default is `~/.claude`. Hive Mind prepares the selected history storage and rejects linked or unsafe paths. The credential directory is selected independently.

The root Telegram bot audits all seven tools. Direct `solve`, `hive` and `task` audit the selected tool before using it. Findings or repair failures block execution. Repair is enabled by default. `--no-agent-config-auto-repair` on `solve` and `hive` or `HIVE_MIND_AGENT_CONFIG_AUTO_REPAIR=0` on any command disable repair. Dry-run and command preparation inspect without changing state. The audit checks Codex stock skills against a reference from the installed CLI or the reviewed custom runtime manifest. Changed, incomplete or linked stock files block admission.

Gemini tasks that explicitly select Hive Mind's native storage adapter use the separately verified adapter version. The custom Codex adapter exists only in images built with `HIVE_MIND_BUILD_CUSTOM_CODEX=true`. Ordinary tasks use the upstream CLIs, which update independently.

TOML repairs preserve unrelated setting values, normalize formatting and remove comments. Clean configuration is left unchanged.

The audit also rejects known global instruction files, rules, legacy prompts and hook manifests. Instruction files and hook manifests require explicit removal or quarantine; inline global hooks/instructions and unapproved Codex profile/agent registrations can be repaired automatically. Clean profiles and unrelated model, permission and concurrency settings are preserved.

### Required Codex capability preflight

For Codex tasks, Hive Mind reads the issue, all issue comments and repository instruction files before launching `codex exec`. Explicitly required plugin selectors (for example, `superpowers@openai-curated`) and skill names (for example, `superpowers:using-superpowers`) are resolved against `codex plugin list --available --json`. Selected providers are installed into the repository-scoped Codex home above and verified before execution.

Every task rebuilds that scope from an empty plugin and skill state. It copies current authentication and non-plugin runtime settings, disables remote plugin synchronization, and materializes only explicitly selected providers from the inspected marketplace. It never copies the parent's plugin cache or global Agent Skills. Thus an image or parent configuration update remains visible without allowing stale or unrequested instructions to enter a task.

The preflight always inspects the exact catalog rendered by `codex debug prompt-input`, even when the task declares no optional capabilities. Every visible entry must resolve to a core skill under the scoped `skills/.system`, an explicitly required repository skill, or a skill under a selected scoped plugin payload. The verbose log records each accepted name, provider, version and normalized path. An unexpected skill, an untrusted path, or an unavailable/unparseable probe on a Codex version that supports it stops execution; capability advisory mode cannot bypass this security check.

If the mounted directory predates an image-provided marketplace or MCP configuration, refresh that parent configuration first; the preflight reports the missing snapshot or exact capability and a remediation command.

Because this mount fully overrides the image's `/home/box/.codex` directory, it can also preserve an older `config.toml` that does not include the Playwright MCP registration added by newer images. After starting a container with an older persisted Codex directory, re-run:

```bash
codex mcp add playwright -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080 --executable-path /home/box/.local/bin/hive-mind-chromium
```

Hive Mind also attempts this default registration repair at runtime when
`codex mcp list` has no Playwright row and `@playwright/mcp` is installed. It
does not overwrite an existing Playwright row that is pending, disabled, or
customized; those states need direct MCP startup debugging.

### Running in Detached Mode

```bash
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy --tty exec -- bash

# Inside the container, run your commands
codex exec --model gpt-5.4-mini "hi"
solve https://github.com/owner/repo/issues/123
```

### Using with Docker Compose

Create a `docker-compose.yml`:

```yaml
version: '3.8'
services:
  hive-mind:
    image: konard/hive-mind:latest
    volumes:
      - box-home:/home/box
    stdin_open: true
    tty: true

volumes:
  box-home:
```

Then run:

```bash
docker-compose run --rm hive-mind
```

## Troubleshooting

### Provider sign-in issues

Check the selected instance’s sign-in status and repeat the corresponding sign-in command if needed.

```bash
hive-manager deploy auth github status
hive-manager deploy auth claude status
hive-manager deploy auth codex status
```

### Docker Issues

```bash
# Check Docker status on host
docker info

# Pull the latest image
docker pull konard/hive-mind:latest

# Rebuild from source
docker build -t hive-mind:local .
```

### Build Issues

If you encounter issues building the image locally:

1. Ensure you have enough disk space (at least 20GB free)
2. Check your internet connection
3. Try building with more verbose output:
   ```bash
   docker build -t hive-mind:local --progress=plain .
   ```

## CI/CD Configuration for Docker Hub Publishing

If you're maintaining a fork or want to publish to your own Docker Hub account, follow these steps to configure GitHub Actions:

### Step 1: Create a Docker Hub Account

1. Go to [hub.docker.com](https://hub.docker.com)
2. Sign up or log in to your account
3. Note your Docker Hub username (e.g., `konard`)

### Step 2: Generate a Docker Hub Access Token

1. Log in to [hub.docker.com](https://hub.docker.com)
2. Click on your username in the top-right corner
3. Select **Account Settings** → **Security**
4. Click **New Access Token**
5. Enter a description (e.g., "GitHub Actions - Hive Mind")
6. Set permissions to **Read, Write, Delete** (required for publishing)
7. Click **Generate**
8. **IMPORTANT:** Copy the token immediately - you won't be able to see it again!
   - Example format: `dckr_pat_1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p`

### Step 3: Add Secrets to GitHub Repository

1. Go to your GitHub repository (e.g., `https://github.com/konard/hive-mind`)
2. Click **Settings** → **Secrets and variables** → **Actions**
3. Click **New repository secret**
4. Add the following two secrets:

   **Secret 1: DOCKERHUB_USERNAME**
   - Name: `DOCKERHUB_USERNAME`
   - Value: Your Docker Hub username (e.g., `konard`)
   - Click **Add secret**

   **Secret 2: DOCKERHUB_TOKEN**
   - Name: `DOCKERHUB_TOKEN`
   - Value: The access token you generated in Step 2
   - Click **Add secret**

### Step 4: Update Docker Image Name

If using a fork, update the image name in `.github/workflows/docker-publish.yml`:

```yaml
env:
  REGISTRY: docker.io
  IMAGE_NAME: YOUR_DOCKERHUB_USERNAME/hive-mind # Change this to your username
```

### Step 5: Verify the Configuration

1. Push changes to the `main` branch
2. Go to **Actions** tab in your GitHub repository
3. Find the "Docker Build and Publish" workflow
4. Check that it completes successfully
5. Verify the image appears on [hub.docker.com/r/YOUR_USERNAME/hive-mind](https://hub.docker.com/r/konard/hive-mind)

### How It Works

- **On Pull Requests:** The workflow tests building the Docker image without publishing
- **On Main Branch:** The workflow builds and publishes to Docker Hub with the `latest` tag
- **On Version Tags:** The workflow publishes with semantic version tags (e.g., `v0.37.0`, `0.37`, `0`)

### Troubleshooting CI/CD

**Build fails with authentication error:**

- Verify `DOCKERHUB_USERNAME` matches your Docker Hub username exactly
- Regenerate `DOCKERHUB_TOKEN` and update the secret

**Image published but can't pull:**

- Ensure the repository on Docker Hub is public (or you're authenticated)
- Check [hub.docker.com](https://hub.docker.com) → Your repositories → hive-mind → Settings → Make Public

**Build succeeds but image doesn't appear:**

- Check you're pushing to the `main` branch (pull requests only test, don't publish)
- Verify the workflow ran in the Actions tab
- Check Docker Hub rate limits haven't been exceeded

## Security Notes

- Each container maintains its own isolated authentication
- No credentials are shared between containers
- No credentials are stored in the Docker image itself
- Authentication happens inside the container after it starts
- Each GitHub/Claude account can have its own container instance
- Docker Hub access tokens should be stored only as GitHub Secrets, never committed to the repository
