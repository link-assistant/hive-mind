# Hive Mind Docker 支持 (languages: [en](DOCKER.md) • zh • [hi](DOCKER.hi.md) • [ru](DOCKER.ru.md))

本文档介绍如何在 Docker 容器中运行 Hive Mind。

对于 Claude 的隔离任务，`CLAUDE_CONFIG_DIR` 决定宿主机 `projects/` 和 `sessions/` 的来源，默认使用 `~/.claude`。任务仅将这两个目录挂载到私有的 `/home/box/.claude`，不会挂载操作员的配置。所选历史目录缺失时，即使默认目录存在也会阻止挂载；准备过程会拒绝链接和不安全路径。Router 模式不会获得供应商历史。独立凭据目录的选择保持独立。完整历史和默认认证迁移仍未完成。详见[英文说明](DOCKER.md#what-a---isolation-docker-task-receives-issue-2190)。

## 快速开始

### 选项 1：使用 Docker Hub 上的预构建镜像（推荐）

参阅 [Hive Mind Manager](./deployment/hive-manager.zh.md) 了解部署与软件包或独立安装方式。请在自己的浏览器中完成服务提供商的提示。直接使用 CLI 的方法请参阅[手动 Docker 和登录命令](./deployment/hive-manager-manual.zh.md)。

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex

hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

在普通镜像中运行 `hive-telegram-bot --isolation docker` 时，请在宿主机启动 Docker，并为机器人容器添加 `-v /var/run/docker.sock:/var/run/docker.sock`。运行机器人的用户须有权访问该套接字。请以该用户的身份在容器内运行 `docker version`，确认输出中有 Server 部分。若要使用嵌套 daemon，请使用 `konard/hive-mind-dind` 镜像的默认入口点，并将 `hive-telegram-bot --isolation docker` 作为容器命令传入。

隔离任务也需要 Git 身份。手动部署时，请在 Docker 宿主机上创建专用 Git 目录，在其中的 `config` 文件里设置 `user.name` 和 `user.email`，并授予镜像中的 `box` 用户该目录的写入权限。创建或重新创建机器人容器时使用以下选项。

```bash
--mount type=bind,source=/root/.hive-mind/git,target=/home/box/.config/git
--env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
```

将已保存的 `gitconfig` 复制到该目录，重新部署时继续使用。`hive-manager` 使用相同的目录结构。如果启动器能够读取 `~/.gitconfig`、自定义 Git 配置文件，或 Docker 无法挂载 XDG Git 目录，每个任务都会得到一份独立副本。对副本的更改仅在该任务中生效。将机器人的凭据和工具存储放在宿主机绑定挂载或 Docker 卷上，使 Docker 守护进程能将同一份数据挂载到任务容器中。

### 选项 2：本地构建

```bash
# 构建生产镜像
docker build -t hive-mind:local .

# 运行镜像
docker run -it hive-mind:local
```

普通、DinD 和 Coolify Dockerfile 支持通过 `--build-arg` 覆盖 Box 基础镜像（`HIVE_MIND_BOX_IMAGE`）、Rust 构建镜像（`HIVE_MIND_RUST_BUILDER_IMAGE`），以及 Claude、Codex、Gemini、Qwen、OpenCode、Agent 和 start-command 的版本（`CLAUDE_CODE_VERSION`、`CODEX_CLI_VERSION`、`GEMINI_CLI_VERSION`、`QWEN_CODE_VERSION`、`OPENCODE_VERSION`、`AGENT_CLI_VERSION`、`START_COMMAND_VERSION`）。普通构建和 Coolify 构建还支持 `HIVE_MIND_DOCKER_CLI_IMAGE`。镜像运行由 `CODEX_CLI_VERSION` 固定版本的官方 `@openai/codex` 发行版。只有使用 `--build-arg HIVE_MIND_BUILD_CUSTOM_CODEX=true` 时，才会构建并安装 Hive Mind 的自定义 Codex 适配器（[issue #4248](./case-studies/issue-4248/README.md)）。Gemini 存储适配器仍针对其原生构建配方指定的确切上游版本，因此在修改 `GEMINI_CLI_VERSION` 之前，请先更新并验证该适配器。

### 选项 3：Docker-in-Docker 镜像

当代理需要在 Hive Mind 容器内运行 Docker、Docker Compose 或 Testcontainers 时，请使用 `konard/hive-mind-dind:latest`。

```bash
# 拉取 Docker-in-Docker 镜像
docker pull konard/hive-mind-dind:latest

# 默认运行方式：privileged 容器会启动内部 dockerd
docker run --rm --privileged -it konard/hive-mind-dind:latest bash

# 在容器内验证嵌套 Docker
docker info
docker run hello-world
```

该镜像默认将内部 Docker daemon 设置为 `DIND_STORAGE_DRIVER=fuse-overlayfs`。这是一个**写时复制（copy-on-write）**驱动，因此数 GB 的 Hive Mind 镜像在磁盘上只占用约一份真实大小——而 `vfs` 会完整复制每一层，使磁盘占用膨胀到镜像大小的数倍，最终以 `failed to register layer: no space left on device` 耗尽磁盘（[issue #1914](https://github.com/link-assistant/hive-mind/issues/1914)）。`fuse-overlayfs` 同时支持 overlay-on-overlay（这正是当初选择 `vfs` 的兼容性原因），镜像已内置 `fuse-overlayfs` 二进制，且 Hive Mind 以 `--privileged` 启动 DinD 容器，因此 `/dev/fuse` 可用。覆盖选项：

- `-e DIND_STORAGE_DRIVER=overlay2`——在支持嵌套 overlay mount 的宿主机上更快，但在 overlay-backed 宿主机上可能失败；
- `-e DIND_STORAGE_DRIVER=vfs`——仅作为最后的兼容性回退；占用数倍磁盘，且正是导致 issue #1914 的配置。

> **已经在旧的 `vfs` 镜像上运行的容器？** 在 bot 容器的 `docker run` 中加上 `-e DIND_STORAGE_DRIVER=fuse-overlayfs` 并重新创建容器——无需重新构建镜像。

如果宿主机支持 Sysbox，优先使用 Sysbox runtime：

```bash
docker run --rm --runtime=sysbox-runc -it konard/hive-mind-dind:latest bash
```

DinD 镜像与 `konard/hive-mind:latest` 分开发布，因此不需要嵌套 Docker 的用户可以继续使用现有的低权限镜像。

### 选项 4：持久 Formal AI 服务

所有 Hive Mind 运行时镜像都包含固定版本的 `formal-ai` 包装器。单独的 `Dockerfile.formal-ai` 基于根 `konard/hive-mind-dind` Telegram 镜像，并运行：

```bash
formal-ai serve --agent-mode --host 0.0.0.0 --port 8080
```

仓库中的 Compose 文件提供完整拓扑：

```bash
docker compose build
docker compose up -d formal-ai
docker compose run --rm hive-mind-solver \
  https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
```

服务及其 Docker 网络都命名为 `link-assistant-formal-ai`，命名卷 `formal-ai-memory` 会在重启后继续保存 `/home/box/.formal-ai`。Solver 会收到：

```text
HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080
```

Hive Mind 会将该端点传给每个 `--isolation docker` 任务。对于 Compose 主机名 `link-assistant-formal-ai`，根容器会在启动前解析外层网络地址，并把可路由 IP 交给嵌套任务。自定义外部主机名保持不变，以保留 DNS、虚拟主机路由和 HTTPS 证书验证。自定义嵌套 Docker 部署应将服务和根容器接入可相互路由的网络。`start-command` 0.31.0 已可在启动时选择网络（[start#154](https://github.com/link-foundation/start/issues/154)），但 `docker run --network` 会*替换*默认网桥，从而切断任务与 GitHub 的连接，因此 Hive Mind 在嵌套任务容器创建之后用 `docker network connect` 把它们接入网络（见下一节）；特殊网络策略仍可能需要把此变量设为嵌套任务可访问的地址。

手动部署示例：

```bash
docker network create link-assistant-formal-ai
docker volume create formal-ai-memory
docker build -f Dockerfile.formal-ai -t hive-mind-formal-ai:local .
docker run -d --privileged --restart unless-stopped \
  --name formal-ai --network link-assistant-formal-ai \
  --network-alias link-assistant-formal-ai \
  -v formal-ai-memory:/home/box/.formal-ai \
  hive-mind-formal-ai:local
docker run --rm --network link-assistant-formal-ai \
  -e HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080 \
  konard/hive-mind:latest \
  solve ISSUE_URL --tool agent --model formal-ai
```

#### 按需启动的 Formal AI 容器（机器人的默认方式）

上面的 Compose 服务会让 Formal AI 一直运行。只是偶尔处理 `--model formal-ai` 的机器人主机并不需要这样，因此 Hive Mind 自己管理该容器：第一个 Formal AI 任务启动它，最后结束的任务再把它停掉。

```text
任务容器 ──docker network connect──▶ hive-mind-formal-ai（internal）
                                        └── hive-mind-formal-ai 容器
                                              └── hive-mind-formal-ai-memory 卷
```

- 容器以 `hive-mind-formal-ai` 为名运行在同名的内部网络上，别名为 `link-assistant-formal-ai`。`--internal` 表示该网络没有对外出口，且不发布任何端口，因此只有接入该网络的任务容器能访问模型，其他任何地方都不能。
- 每个任务持有一份以其 session id（同时也是容器名）为键的租约。每次对账都会依据 Docker 重新推导租约，因此崩溃的任务不会永久占住容器，而仍在创建中的任务会在一小时的启动窗口内保留租约。
- 任务容器在启动 Formal AI 容器的同一临界区内通过 `docker network connect` 接入，并以容器地址（而非 DNS 别名）作为 `HIVE_MIND_FORMAL_AI_BASE_URL`。
- 如果容器无法启动或接入失败，任务会被停止，而不是改用其他模型继续（[issue #2146](https://github.com/link-assistant/hive-mind/issues/2146)）。
- 内存保存在 `hive-mind-formal-ai-memory` 卷中，该卷永远不会被删除——容器停止时不会，镜像更换时也不会。
- 每次启动前，一个以 `box`（1001:1001）运行的一次性容器会检查能否写入内存卷。只有在不能写入时，才会（以 root）把该卷 `chown -R` 回 `box`，并在 bot 日志中记录 `[formal-ai] memory volume was owned by <uid:gid>; fixed`。健康的卷不会被 chown（[issue #3583](https://github.com/link-assistant/hive-mind/issues/3583)）。
- `/health` 响应后会读取 sidecar stdout 的前几行。`logging_failure` 记录会在 bot 日志以及该 sidecar 服务的每个任务的 solve 日志中变成警告。
- 删除 sidecar 容器之前，`docker logs --timestamps` 会保存到 bot 日志目录（`HIVE_MIND_LOG_DIR`，默认 `~/.hive-mind/logs`）中的 `formal-ai-sidecar-<启动时间>.log`。保留最新的 `HIVE_MIND_FORMAL_AI_SIDECAR_LOG_KEEP` 个文件（默认 50；`0` 表示关闭）。

在没有租约期间，镜像会通过 pull `HIVE_MIND_FORMAL_AI_UPDATE_TAG` 并比较摘要来刷新。新摘要只会经由 Formal AI 的持久化内存升级契约（[formal-ai#982](https://github.com/link-assistant/formal-ai/issues/982)）被采纳：先执行 `memory upgrade-status` 预检，再执行带逐字节备份与回执的 `memory migrate`，然后启动新镜像，其 `/health` 必须报告内存兼容。迁移之后的任何失败都会恢复回执中记录的备份并保留原镜像。已安装的 agentic CLI 和运维工具（`claude-profiles`、`gh-setup-git-identity`、`gh-pull-all`、`gh-load-issue`、`gh-load-pull-request`、`gh-upload-log`）在相同的空闲条件下刷新。两者的环境变量见 [Configuration](CONFIGURATION.zh.md)。

#### 宿主镜像透传（避免重复下载数 GB 镜像）

当机器人以 `--isolation docker` 在发布版 DinD 镜像内运行时，每个任务都会以*嵌套*的
`docker run konard/hive-mind-dind:<release-tag> …` 启动。发布镜像会从已发布的
`HIVE_MIND_VERSION` 写入 `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG`，所以即使父容器以
`konard/hive-mind-dind:latest` 启动，子容器仍使用同一个不可变发布标签。该嵌套
`docker run` 与**内部** dockerd 通信，而内部镜像库一开始是**空的**（部署会在
`docker commit` 之前清空 `/var/lib/docker`）。于是 Docker 报告
`Unable to find image '…' locally` 并拉取新副本——而 Hive Mind 镜像有数 GB，因此第一个
隔离任务可能要花很长时间（或耗尽磁盘）去重新下载一个**宿主机已有**的镜像。参见
[issue #1914](https://github.com/link-assistant/hive-mind/issues/1914) 和
[#1879](https://github.com/link-assistant/hive-mind/issues/1879)。

基础镜像（`ghcr.io/link-foundation/box-dind`）可以从宿主机自动播种内部 daemon——**宿主镜像透传**——
但前提是把宿主机的 Docker 套接字 bind-mount 进容器。**如果不挂载该套接字，透传将静默无效**，
内部 daemon 保持为空。请挂载它并设置允许列表：

```bash
docker run -dit --privileged --name hive-mind --restart unless-stopped \
  # ... 你常用的凭据挂载 ...
  -v /var/run/docker.sock:/var/run/host-docker.sock:ro \
  -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind" \
  konard/hive-mind-dind:latest bash -l -c 'bash /home/box/start-bot.sh'
```

透传由以下环境变量控制（由 `box-dind` 识别）：

| 变量                               | 默认值                      | 用途                                                                        |
| ---------------------------------- | --------------------------- | --------------------------------------------------------------------------- |
| `DIND_HOST_PASSTHROUGH`            | `public`                    | `off`、`public`（仅复制带有公共注册表 digest 的镜像）或 `all`。             |
| `DIND_HOST_DOCKER_SOCK`            | `/var/run/host-docker.sock` | 宿主套接字在容器内的挂载位置。Hive Mind 读取同一个变量。                    |
| `DIND_HOST_PASSTHROUGH_IMAGES`     | _(空 = 任意)_               | 以空格分隔的镜像名允许列表，例如 `konard/hive-mind konard/hive-mind-dind`。 |
| `DIND_HOST_PASSTHROUGH_REGISTRIES` | _(空)_                      | `public` 模式下可选的注册表允许列表。                                       |

在默认的 `public` 模式下，只有携带公共注册表 digest 的镜像才会被复制，因此宿主副本必须是
已拉取/推送的镜像（仅本地 `docker build`、没有 `RepoDigest` 的镜像会被跳过——请先推送，或使用 `all`）。

发布部署中，请在最终机器人容器启动前确保宿主机也有精确的子镜像标签。只拉取 `:latest`
已经不够，因为发布镜像会固定 `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG`：

```bash
TAG="$(docker image inspect konard/hive-mind-dind:latest \
  --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | sed -n 's/^HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG=//p' \
  | tail -1)"
docker pull "konard/hive-mind-dind:${TAG:-latest}"
```

对于带 `--docker-socket` 的 `--variant dind`，`hive-manager deploy` 会自动完成这一步：
当发布 tag 与部署镜像是同一个镜像时，它把任务固定到该 tag，在 `prepare`/`apply` 时拉取它，
并把完整引用同时作为 `HIVE_MIND_DOCKER_ISOLATION_IMAGE` 和
`DIND_HOST_PASSTHROUGH_IMAGES` allowlist 传入。参见
[hive-manager](./deployment/hive-manager.zh.md) 和
[issue #4144](https://github.com/link-assistant/hive-mind/issues/4144)。

**启动预检。** 启用 `--isolation docker` 时，机器人会在启动时探测内部 daemon 并记录结果，
让配置错误立即暴露，而不是在任务执行中变成意外拉取：

- ✅ 镜像已存在 → 隔离任务复用它（无需拉取）；
- ⚠️ 套接字**未**挂载 → 提示你添加套接字挂载 + 允许列表；
- ⚠️ 套接字已挂载但镜像仍缺失 → 提示你检查透传模式/允许列表/digest；
- ⚠️ 内部 daemon 使用 `vfs` 存储驱动 → 提示你切换到 `fuse-overlayfs`（issue #1914 的磁盘膨胀根因）；
- ⚠️ Docker data root 可用空间不足且镜像仍缺失 → 警告即将进行的拉取可能耗尽磁盘。

以 `--verbose`（或 `TELEGRAM_BOT_VERBOSE=true`）运行机器人可查看底层
`docker image inspect` 跟踪。

**任务容器保留。** 当 Docker 隔离任务进入终止状态时，Hive Mind 会在成功运行后移除任务容器，
从而回收其可写层，同时保留宿主侧的 start-command 日志。失败的运行默认会保留用于排查，
Telegram 完成消息会包含检查和清理命令。可通过
`HIVE_MIND_KEEP_TASK_CONTAINER=always|on-failure|never` 覆盖策略（默认：`on-failure`）。

#### Docker 任务资源限制

从 Telegram 启动的 Docker 任务默认将内存限制为宿主机 RAM 的 25%。
CPU 和磁盘限制可选；可按需覆盖内存限制：

```bash
hive-telegram-bot --isolation docker \
  --container-cpu 50% \
  --container-memory 2GiB \
  --container-disk 20GB
```

对应的环境变量为 `TELEGRAM_CONTAINER_CPU`、`TELEGRAM_CONTAINER_MEMORY` 和
`TELEGRAM_CONTAINER_DISK`。CPU 值可以是固定核心数（如 `1.5`），也可以是宿主机逻辑 CPU
数量的百分比。内存和磁盘接受十进制单位（`MB`、`GB`、`TB`）、二进制单位（`MiB`、
`GiB`、`TiB`）或百分比。内存百分比以宿主机总内存为基准；磁盘百分比以任务启动时文件系统
的可用空间为基准。

系统不会推断任何限制：省略设置会保留原有的无限制行为。Docker 会在任务命令运行前、任务仍由
启动闸门阻挡时应用 CPU 和内存限制。Docker 存储配额无法跨存储驱动可移植，因此 Hive Mind
在每次会话监控轮询时（默认每 30 秒）针对容器可写层执行磁盘限制。用量超过限制时，容器会被
停止，完成消息会报告实测用量和配置的限制。Docker daemon 必须已委派相应的 CPU 和内存
cgroup controller；如果 Docker 无法应用请求的内核限制，Hive Mind 会在任务命令运行前移除
或停止容器，并始终保持启动闸门关闭，同时报告启动失败，而不会让任务在没有限制的情况下静默运行。

**CPU 惩罚（issue #2801）。** 长时间占满全部 CPU 的 Docker 任务会被限流，负载下降后再解除。`--isolation docker` 下默认开启。「全部 CPU」指 Docker 宿主机的 CPU（`docker info` NCPU，每 5 分钟重新读取）；如果 `--container-cpu` 更低，则以它为准。

1. 任务在 15 分钟内平均占用不低于这些 CPU 的 95% 时，会话监控对其容器执行 `docker update --cpus 2`。
2. 任务在 15 分钟内平均低于限额的 65%（2 个 CPU 的限额即 1.3 核，即总量的 32.5% + 32.5%）时，解除限流，恢复为 `--container-cpu` 或宿主机 CPU 数。
3. 随后重新开始观察：再占满全部 CPU 15 分钟会再次被限流。

选项：`--container-cpu-penalty-cpus`（2）、`--container-cpu-penalty-trigger`（95%）、`--container-cpu-penalty-trigger-window`（15m）、`--container-cpu-penalty-release`（65%）、`--container-cpu-penalty-release-window`（15m），对应环境变量 `TELEGRAM_CONTAINER_CPU_PENALTY_*`。关闭：`--no-container-cpu-penalty`。惩罚状态在 bot 重启后保留；被限流过的任务，其完成消息中会有 `🐢 CPU penalty` 一节。

**手动回退。** 要立即为正在运行的容器播种（或当你无法更改部署时），把宿主镜像复制进内部 daemon：

```bash
IMAGE="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE || true)"
TAG="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG || true)"
node scripts/preload-dind-isolation-image.mjs \
  --container hive-mind --image "${IMAGE:-konard/hive-mind-dind:${TAG:-latest}}"
```

它以 `docker save … | docker exec -i <container> docker load` 流式传输，因此 tarball 永不落盘；
如果内部 daemon 已有该镜像，则为空操作。镜像就位后，start-command 的原生 Docker 后端会自动复用它
（Docker 默认的 "missing" 拉取策略——仅在镜像缺失时拉取，因此不会重复下载）。

### 选项 4：开发模式（Gitpod 风格）

出于开发目的，旧版 `Dockerfile` 提供了一个 Gitpod 兼容的环境：

```bash
# 构建开发镜像
docker build -t hive-mind-dev .

# 挂载凭据运行
docker run --rm -it \
    -v ~/.config/gh:/home/box/.persisted-configs/gh:ro \
    -v ~/.local/share/claude-profiles:/home/box/.persisted-configs/claude:ro \
    -v ~/.config/claude-code:/home/box/.persisted-configs/claude-code:ro \
    -v "$(pwd)/output:/home/box/output" \
    hive-mind-dev
```

## 身份验证

先启动实例，再进行登录。每条命令使用该实例的持久化状态。在浏览器中打开显示的链接。将 Claude 授权码粘贴回命令，在浏览器中输入其他服务显示的设备代码。

```bash
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

有关 SSH、配置文件或手动登录，请参阅[登录指南](./deployment/hive-manager.zh.md#headless-sign-in)和[手动命令](./deployment/hive-manager-manual.zh.md#sign-in-on-the-host-or-in-the-container)。

## Docker 中的 Playwright MCP 状态

镜像构建现在会为 Claude 和 Codex 注册 Playwright MCP：

- `claude mcp add playwright -s user -- ...`
- `codex mcp add playwright -- ...`

CI 工作流还会构建 Docker 镜像并验证：

- `playwright --version` 可作为 CLI fallback 使用；
- `npx --no-install @playwright/mcp --help` 可在不重新安装 MCP 包的情况下运行；
- `claude mcp list` 将 Playwright server 报告为 connected/enabled，而不是 pending 或 unavailable；
- `codex mcp list` 将 Playwright server 报告为 connected/enabled，而不是 pending 或 unavailable。

如果运行中的容器里 `codex mcp list` 仍显示 `No MCP servers configured yet`，最可能的原因是从宿主机挂载了 `/home/box/.codex`。在此镜像中 `HOME=/home/box`，因此挂载 `/home/box/.codex` 会替换镜像内置的 Codex 配置，包括预配置的 MCP 条目。

这意味着：

- 发布的镜像可能是正确的；
- 运行时容器仍可能显示 Codex 未配置；
- 差异来自持久化宿主机状态覆盖了容器默认值。

快速确认方式是比较以下两种情况：

```bash
# 不挂载宿主机 Codex 状态的新容器
docker run --rm -it konard/hive-mind:latest bash -lc 'codex mcp list'

# 挂载宿主机持久化 Codex 状态的容器
docker run --rm -it \
  -v /root/.hive-mind/codex:/home/box/.codex \
  konard/hive-mind:latest \
  bash -lc 'codex mcp list'
```

如果第一条命令显示 `playwright` 而第二条没有，则宿主机挂载的 Codex 目录就是差异来源。

## 前提条件

1. **Docker**：安装 Docker Desktop 或 Docker Engine（版本 20.10 或更高）
2. **网络连接**：拉取镜像和身份验证需要

## 目录结构

```
.
├── Dockerfile                    # 基于 ghcr.io/link-foundation/box 的生产镜像
├── Dockerfile.dind               # 基于 ghcr.io/link-foundation/box-dind 的 Docker-in-Docker 镜像
├── experiments/
│   └── solve-dockerize/
│       └── Dockerfile            # 旧版 Gitpod 兼容镜像（已归档）
├── scripts/
│   └── verify-docker-image.sh    # Docker 镜像验证脚本
└── docs/
    └── DOCKER.zh.md              # 本文件
```

## 高级用法

### 使用持久化存储运行

要在容器重启之间持久化身份验证和工作内容，请挂载各工具实际使用的目录，而不是通用的 `/home/box` 卷。我们的 Docker 镜像中 `HOME=/home/box`，因此 Codex 将配置和 rollout 存储在 `/home/box/.codex`，将共享凭据、SQLite 和审计状态存储在 `/home/box/.hive-mind`（[issue #4248](./case-studies/issue-4248/README.md)）。请同时持久化这两个目录。

```bash
# Host directories used by the current local Docker workflow
mkdir -p /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents/skills /root/.hive-mind/gh
touch -a /root/.hive-mind/claude.json

# Run with persistent mounts
docker run -dit --user box --name hive-mind --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/agents:/home/box/.agents \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Fix ownership after the container starts
BOX_UID=$(docker exec hive-mind id -u box)
chown -R $BOX_UID:$BOX_UID /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents /root/.hive-mind/gh
chown $BOX_UID:$BOX_UID /root/.hive-mind/claude.json
```

挂载的两个 Codex 目录保存了我们依赖的文件：

- `/home/box/.hive-mind/codex-auth/auth.json`（共享凭据；`/home/box/.codex/auth.json` 是指向它的链接，因此只持久化 `/home/box/.codex` 会在重新创建容器时丢失登录状态）
- `/home/box/.hive-mind/codex-sqlite/`（`CODEX_SQLITE_HOME`，由根进程、任务和 Router sidecar 共享）
- `/home/box/.hive-mind/codex-audit/<session>/`（每个任务的审计输出）
- `/home/box/.codex/config.toml`
- `/home/box/.codex/sessions/`、`archived_sessions/`、`thread-writer-locks/` 和 `rollout-migrations/`
- `/home/box/.codex/hive-mind/repositories/<owner>/<repo>/`（仓库作用域的能力工作状态，每个任务前重建）

可选的 `/home/box/.agents` 保存长期运行容器自身的用户级 Agent Skill。`--isolation docker` 任务**不会**整体继承这些目录：自 [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190) 起，任务容器只挂载凭据和选定的会话目录。Claude 为凭据文件 `~/.claude/.credentials.json` 以及 `~/.claude/projects`、`~/.claude/sessions`；Codex 为 `~/.hive-mind/codex-auth/`、`~/.hive-mind/codex-sqlite/`、`~/.hive-mind/codex-audit/<session>/` 和 `~/.codex/{sessions,archived_sessions,thread-writer-locks,rollout-migrations}/` 目录。插件、marketplace、技能、MCP 服务器和设置均来自镜像，并随容器一起消失。Hive Mind 在 `codex exec` 前读取 issue、全部评论和仓库指令文件，解析明确要求的插件和 Agent Skill，并将选定的提供者安装到 `.codex/hive-mind/repositories/<owner>/<repo>`。每个任务都从空的插件/技能状态重建此作用域，关闭远程插件同步，且不复制主机缓存或全局技能。技能文件不会部署或提交到目标仓库。

**共享的 Codex 凭据目录。** Codex 挂载整个 `~/.hive-mind/codex-auth` 目录而不是单个文件，因此任何任务、根进程或 Router sidecar 对凭据的原子替换对所有进程都可见；写入方会获取官方的 `auth.lock` 和 `auth.json.lock` 锁（[issue #4248](./case-studies/issue-4248/README.md)）。Claude 仍使用文件绑定挂载，主机原子替换文件后该挂载仍指向旧 inode；[issue #3785 案例研究](./case-studies/issue-3785/README.md) 记录了这一限制。

根 Telegram bot 以及每次 `solve`/`hive` 启动都会在工具连接检查前审计已知的全局 Claude/Codex 配置入口，默认启用修复。`--no-agent-config-auto-repair` 或 `HIVE_MIND_AGENT_CONFIG_AUTO_REPAIR=0` 仅关闭修复；仍有发现项或修复失败时，执行会被阻止。Dry-run 和命令准备检查不会修复状态。审计会将现有 Codex 内置技能与同一版本 CLI 在无凭据的隔离目录中生成的目录清单进行比较。内容被修改、缺失或包含链接时会阻止启动。明确选择 Hive Mind 原生存储适配器的 Gemini 任务会使用单独验证的适配器版本。自定义 Codex 适配器只存在于使用 `HIVE_MIND_BUILD_CUSTOM_CODEX=true` 构建的镜像中。普通任务使用独立更新的上游 CLI。

镜像会在发布构建时安装最新的稳定版代理 CLI，Hive Mind 会默认更新这些 CLI。可设置 `HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE=0` 来保留所选镜像中的版本，或使用 `HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE` 排除指定 CLI。单个任务可用 `--no-tool-update` 跳过启动时的更新。运行 `hive-manager deploy update` 会拉取所选任务镜像并重新创建机器人。参见[构建和部署说明](./DOCKER.md#updating-task-images-and-their-clis)。

TOML 修复保留无关设置值，但会规范格式并移除注释。干净的配置保持不变。

审计还会拒绝已知的全局指令文件、规则、旧提示和钩子清单。指令文件和钩子清单需要明确删除或隔离；内联全局钩子/指令以及未经批准的 Codex 配置档/代理注册可以自动修复。干净的配置档及其他模型、权限和并发设置会保留。

若 catalog 中没有要求的提供程序，预检会在 AI harness 启动前报告确切能力。请在父容器中运行 `codex plugin list --available --json` 以检查或刷新 marketplace。预检会为每个任务通过 `codex debug prompt-input` 验证完整的模型可见目录，即使没有声明可选能力也会执行。仅允许作用域内的核心技能、明确要求的仓库技能，以及选定作用域插件的技能；意外技能、不受信任的路径，或在支持该命令的 CLI 上不可用/无法解析的探测结果都会停止执行。详细日志会显示每个已接受技能的名称、提供者、版本和规范化路径。

如果持久化的 `/home/box/.codex/config.toml` 来自较旧镜像，可能缺少新版镜像添加的 Playwright MCP 注册。容器启动后可重新运行：

```bash
codex mcp add playwright -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080
```

当 `codex mcp list` 没有 Playwright 行且已安装 `@playwright/mcp` 时，Hive Mind 也会在运行时尝试这种默认注册修复。它不会覆盖已有的 pending、disabled 或自定义 Playwright 行；这些状态需要直接调试 MCP 启动路径。

### 以守护进程模式运行

```bash
# Start a detached container with persistent auth mounts
docker run -dit --user box --name hive-worker --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Execute commands in the running container
docker exec -it hive-worker bash

# Inside the container, run your commands
codex exec --model gpt-5.4-mini "hi"
solve https://github.com/owner/repo/issues/123
```

### 使用 Docker Compose

创建 `docker-compose.yml`：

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

然后运行：

```bash
docker-compose run --rm hive-mind
```

## 故障排除

### 登录问题

检查所选实例的登录状态，并在需要时重新运行相应的登录命令。

```bash
hive-manager deploy auth github status
hive-manager deploy auth claude status
hive-manager deploy auth codex status
```

### Docker 问题

```bash
# 检查宿主机上的 Docker 状态
docker info

# 拉取最新镜像
docker pull konard/hive-mind:latest

# 从源代码重新构建
docker build -t hive-mind:local .
```

### 构建问题

如果在本地构建镜像时遇到问题：

1. 确保有足够的磁盘空间（至少 20GB 空余）
2. 检查网络连接
3. 尝试使用更详细的输出进行构建：
   ```bash
   docker build -t hive-mind:local --progress=plain .
   ```

## 路由器隔离（实验性）

把凭据挂载进容器，等于把凭据本身交给里面的智能体。`--use-router` 提供了另一条路：订阅留在内部 Docker 网络上唯一的 `hive-mind-router` sidecar 中，每个任务容器只拿到仅限自身的短期令牌，以及属于自己的请求日志。

```bash
solve https://github.com/owner/repo/issues/42 --isolation docker --use-router
```

不加该选项则一切照旧。设计、配置以及实验阶段的边界见[路由器隔离](./ROUTER.zh.md)；如何读取由此产生的审计轨迹见[收集日志](./COLLECTING-LOGS.zh.md)。

## 发布到 Docker Hub 的 CI/CD 配置

如果您正在维护一个 fork 或想要发布到自己的 Docker Hub 账户，请按照以下步骤配置 GitHub Actions：

### 步骤 1：创建 Docker Hub 账户

1. 访问 [hub.docker.com](https://hub.docker.com)
2. 注册或登录您的账户
3. 记下您的 Docker Hub 用户名（例如 `konard`）

### 步骤 2：生成 Docker Hub 访问令牌

1. 登录 [hub.docker.com](https://hub.docker.com)
2. 点击右上角的用户名
3. 选择 **Account Settings** → **Security**
4. 点击 **New Access Token**
5. 输入描述（例如"GitHub Actions - Hive Mind"）
6. 将权限设置为 **Read, Write, Delete**（发布所需）
7. 点击 **Generate**
8. **重要**：立即复制令牌——您将无法再次查看它！
   - 示例格式：`dckr_pat_1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p`

### 步骤 3：向 GitHub 仓库添加 Secret

1. 进入您的 GitHub 仓库（例如 `https://github.com/konard/hive-mind`）
2. 点击 **Settings** → **Secrets and variables** → **Actions**
3. 点击 **New repository secret**
4. 添加以下两个 secret：

   **Secret 1: DOCKERHUB_USERNAME**
   - 名称：`DOCKERHUB_USERNAME`
   - 值：您的 Docker Hub 用户名（例如 `konard`）
   - 点击 **Add secret**

   **Secret 2: DOCKERHUB_TOKEN**
   - 名称：`DOCKERHUB_TOKEN`
   - 值：在步骤 2 中生成的访问令牌
   - 点击 **Add secret**

### 步骤 4：更新 Docker 镜像名称

如果使用 fork，请在 `.github/workflows/docker-publish.yml` 中更新镜像名称：

```yaml
env:
  REGISTRY: docker.io
  IMAGE_NAME: YOUR_DOCKERHUB_USERNAME/hive-mind # 将此处改为您的用户名
```

### 步骤 5：验证配置

1. 将更改推送到 `main` 分支
2. 进入 GitHub 仓库的 **Actions** 选项卡
3. 找到"Docker Build and Publish"工作流
4. 检查其是否成功完成
5. 验证镜像出现在 [hub.docker.com/r/YOUR_USERNAME/hive-mind](https://hub.docker.com/r/konard/hive-mind)

### 工作原理

- **Pull Request 时**：工作流测试构建 Docker 镜像，但不发布
- **main 分支时**：工作流构建并以 `latest` 标签发布到 Docker Hub
- **版本标签时**：工作流以语义化版本标签发布（例如 `v0.37.0`、`0.37`、`0`）

### CI/CD 故障排除

**因身份验证错误导致构建失败：**

- 验证 `DOCKERHUB_USERNAME` 与您的 Docker Hub 用户名完全匹配
- 重新生成 `DOCKERHUB_TOKEN` 并更新 secret

**镜像已发布但无法拉取：**

- 确保 Docker Hub 上的仓库是公开的（或您已通过身份验证）
- 检查 [hub.docker.com](https://hub.docker.com) → 您的仓库 → hive-mind → Settings → Make Public

**构建成功但镜像未出现：**

- 检查您是否推送到了 `main` 分支（Pull Request 仅测试，不发布）
- 验证工作流是否在 Actions 选项卡中运行
- 检查是否超出了 Docker Hub 速率限制

## 安全说明

- 每个容器维护其独立的身份验证
- 容器之间不共享凭据
- Docker 镜像本身不存储任何凭据
- 身份验证在容器启动后在内部进行
- 每个 GitHub/Claude 账户可以拥有自己的容器实例
- Docker Hub 访问令牌应仅作为 GitHub Secret 存储，绝不提交到仓库
