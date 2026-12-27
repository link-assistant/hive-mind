# Hive Mind 手动运维 (语言: [en](hive-manager-manual.md) • zh • [hi](hive-manager-manual.hi.md) • [ru](hive-manager-manual.ru.md))

如果 `hive-manager` 启动器不可用，可以直接运行以下命令。部署、Docker 守护进程和代理命令在 Docker 主机执行。远程主机先用常规 SSH 配置或 `ssh -J gateway,edge-bastion deploy@hive.internal` 连接。示例用 Linux Bash，并使用部署配置中的路径、镜像和名称。配置中的相对路径以该配置所在目录为基准。

<a name="create-and-configure-an-instance"></a>

## 创建及配置实例

示例创建名为 `hive-mind` 的**新**普通实例。使用现有状态目录时跳过初始化代码。状态目录可能含凭据，应限制访问。

```bash
name=hive-mind
image=konard/hive-mind:latest
state="$HOME/.hive-mind"
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")

(
  set -e
  umask 077
  mkdir -- "$state"
  mkdir -- "$state"/{claude,codex,agents,gh,git,hive,start-command,start-logs}
  printf '{}\n' > "$state/claude.json"
  touch "$state/git/config"
  docker run --rm --pull never --network none --user root --entrypoint bash \
    --mount "type=bind,source=$state,target=/state" "$image_id" -c '
      set -e
      umask 077
      for config in claude/settings.json codex/config.toml; do
        if [ -f "/home/box/.$config" ]; then
          cp -- "/home/box/.$config" "/state/$config"
        fi
      done
      chown -R box:box /state/*
    '
)
```

初始设置及后续替换都使用同一份挂载列表。拉取镜像相当于 `deploy prepare`。使用相同参数调用 `docker create` 会创建一个停止的候选容器，可在启动前检查命令和挂载。

```bash
state_mounts=(
  --mount "type=bind,source=$state/claude,target=/home/box/.claude"
  --mount "type=bind,source=$state/claude.json,target=/home/box/.claude.json"
  --mount "type=bind,source=$state/codex,target=/home/box/.codex"
  --mount "type=bind,source=$state/agents,target=/home/box/.agents"
  --mount "type=bind,source=$state/gh,target=/home/box/.config/gh"
  --mount "type=bind,source=$state/git,target=/home/box/.config/git"
  --mount "type=bind,source=$state/hive,target=/home/box/.hive-mind"
  --mount "type=bind,source=$state/start-command,target=/home/box/.start-command"
  --mount "type=bind,source=$state/start-logs,target=/tmp/start-command/logs"
  --env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
)
runtime=(--env TELEGRAM_ISOLATION=screen)
docker run -d --pull never --name "$name" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "$image_id" sleep infinity
```

DinD 使用 `konard/hive-mind-dind:latest`，将 `runtime` 数组替换为 `(--privileged --mount "type=volume,source=$name-dind-data,target=/var/lib/docker")`。若普通实例要访问主机的 Docker 守护进程，设置 `runtime=(--group-add "$(stat -c '%g' /var/run/docker.sock)" --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock)`。若 DinD 需透传主机镜像，在 `/var/run/host-docker.sock` 只读绑定套接字、加入套接字组，并将 `DIND_HOST_PASSTHROUGH_IMAGES` 和 `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` 设为部署镜像。权限和存储说明见 [Docker 指南](../DOCKER.zh.md)。

<a name="sign-in-on-the-host-or-in-the-container"></a>

## 在主机或容器中登录

在实例内部运行命令，使各实例的凭据分开。浏览器中完成供应商的流程期间，保留命令运行。Claude 从标准输入接收授权码，Codex 和 GitHub 显示需要输入到浏览器的验证码。

```bash
docker exec -i --user box "$name" claude auth login
docker exec -i --user box "$name" codex login --device-auth
docker exec -i --user box "$name" env GH_BROWSER=true gh-setup-git-identity --web --skip-ssh-key
```

用相同的 `docker exec` 前缀执行 `claude auth status`、`codex login status`、`gh auth status --hostname github.com`。主机账户直接运行供应商命令。工作站远程登录时，`ssh -T hive-production 'docker exec -i --user box hive-mind claude auth login'` 会保留 Claude 的标准输入。供应商要求终端时，用 `docker exec -it --user box "$name" bash`，远程连接可加 `ssh -t`。若 Git 身份助手不可用，依次运行 `gh auth login --hostname github.com --git-protocol https --scopes repo,workflow,user,read:org,gist --web` 和 `gh auth setup-git`，将 `git config --global user.name` 和 `user.email` 设为选定的提交身份。显示的验证码在 [GitHub 设备激活页](https://github.com/login/device) 输入。

Codex 设备码登录不可用时，可在普通 SSH 主机上转发回调以使用浏览器登录，或在本地浏览器登录后将凭据缓存复制到目标账户的私有 Codex 目录。使用本文挂载的容器把缓存存到 `$state/codex`，并赋予 `box` 读取权限。[Codex 登录备选方案](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

已有命名 Claude 配置可用 `claude-profiles --help` 查看迁移命令。如果还需要配置 GitHub SSH 密钥，直接运行 `gh-setup-git-identity`。

<a name="start-the-bot-update-or-roll-back"></a>

## 启动机器人、更新或回滚

在私有的 `telegram.env` 文件存放机器人令牌和设置。使用现有 LINO 配置时，用 `(--mount "type=bind,source=$PWD/telegram-manager.lino,target=/home/box/telegram-manager.lino,readonly" --env HIVE_MIND_CONFIGURATION_FILE=/home/box/telegram-manager.lino)` 替换 `bot` 数组。保证 `box` 可读。参见 [Telegram 配置](../CONFIGURATION.zh.md)。

```bash
bot=(--env-file "$PWD/telegram.env")
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
docker run --rm --pull never --network none --user box --entrypoint bash "$image_id" -ec '
  source_path=$(dirname "$(readlink -f "$(command -v hive)")")
  node "$source_path/verify-agent-runtime.mjs"
'
docker run --rm --pull never --network none --user box "${state_mounts[@]}" \
  "${bot[@]}" --entrypoint hive-telegram-bot "$image_id" --dry-run
docker create --pull never --name "$name.candidate" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "${bot[@]}" "$image_id" hive-telegram-bot
```

两项检查都通过且没有其他发布操作时继续。用 `docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}'` 核对容器的确切 ID。确认没有早先的 `.previous` 容器后，停止旧实例并改名为 `$name.previous`，再把候选容器改名为 `$name` 并启动。

```bash
docker stop "$name" &&
  docker rename "$name" "$name.previous" &&
  docker rename "$name.candidate" "$name" &&
  docker start "$name"
docker inspect --format '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}' "$name"
docker logs --tail 60 "$name"
```

再次检查以确认就绪。替换完成后若需撤销，停止当前实例并改用空闲名称，把 `$name.previous` 改回活动名称并启动。更新中断时，可能只留下停止的 `.candidate` 和 `.previous`，没有活动名称。此时可以恢复启动 `.previous`，或在确定继续部署时启用已验证的候选容器。由 Manager 建立的部署可能把上一个正常容器命名为 `$name.rollback`。改名前核对 ID。所有替换共用同一状态目录。删除停止的回滚容器前，核对 ID 并确认无需保留。

| 操作                         | 原生命令                                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态和日志                   | `docker inspect --format '{{.State.Status}}' "$name"` 和 `docker logs --follow --tail 60 "$name"`                                                                                                                |
| 启动、停止或重启             | `docker start "$name"`、`docker stop "$name"` 或 `docker restart "$name"`                                                                                                                                        |
| 删除停止的实例，保留绑定挂载 | `docker container rm "$name"`                                                                                                                                                                                    |
| 以实例用户身份执行           | `docker exec -i --user box "$name" COMMAND ARG`                                                                                                                                                                  |
| 检查磁盘和运行时             | `df -h "$state"`、`docker version`、`docker system df -v` 及 `docker exec --user box "$name" hive --version`                                                                                                     |
| Docker 守护进程状态或启动    | `systemctl status docker.service` 或 `sudo systemctl start docker.service`                                                                                                                                       |
| 重启 systemd 主机            | `sudo systemctl reboot`                                                                                                                                                                                          |
| Compose 或 Helm              | `docker compose -f compose.yaml --env-file telegram.env up -d` 或 `helm upgrade --install hive-mind CHART -f values.yaml`。参数值见 [Chart 指南](../../README.zh.md#helm-installation-kubernetes-experimental)。 |

<a name="back-up-restore-and-diagnose"></a>

## 备份、恢复和诊断

停止实例后再备份，以确保全部绑定挂载中的状态一致。DinD 卷或自定义挂载单独备份。私有归档保存在状态目录之外，只将可信归档恢复到新目录。跨系统恢复时，如用户不同，注意保留所有权。

```bash
archive="$PWD/hive-mind-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
(umask 077; set -o noclobber; tar -czf - -C "$state" . > "$archive")
tar -tzf "$archive" >/dev/null

restore="$HOME/.hive-mind-restored"
(umask 077; mkdir -- "$restore" && tar -xzf "$archive" -C "$restore")
```

在主机上用 `docker stats --no-stream "$name"`、`docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}' "$name"`、`journalctl -u docker.service --since '1 hour ago' -n 80` 和 `journalctl -k --since '1 hour ago' -n 80`。排查事故时，用任务起止时间限定日志。较早的启动可用 `journalctl --list-boots` 查找，使用 `-b` 选择。容器内查看 `/sys/fs/cgroup/memory.events`、`cpu.stat`、`pids.current` 和可用的压力文件。运行 `docker exec --user box "$name" ps -eLo pid,tid,stat,wchan:32,comm` 和 `docker exec --user box "$name" df -h /dev/shm` 查看线程和共享内存。对选定 PID，在容器中两次采样 `/proc/PID/io` 和 `/proc/PID/syscall` 并比较计数。有 iproute2 和足够权限时，`ss -xnp` 显示该进程命名空间中已连接的 Unix 流套接字队列。

用 `docker info --format '{{.LiveRestoreEnabled}}'` 检查守护进程是否启用实时恢复。在 systemd 主机上，以 root 私下备份现有 `/etc/docker/daemon.json`。在候选副本中加入 `"live-restore": true` 并保留其余设置。没有文件则从空 JSON 对象开始。用 `dockerd --config-file CANDIDATE --validate` 校验，安装至原路径并运行 `systemctl reload docker.service`。确认 `docker info --format '{{.LiveRestoreEnabled}}'` 返回 `true`。如果失败，还原备份或删除新文件，再重新加载。[Docker 实时恢复](https://docs.docker.com/engine/daemon/live-restore/)

<a name="maintenance-and-task-operations"></a>

## 维护及任务操作

在主机上直接运行软件包的程序，或用 `docker exec -i --user box "$name"` 前缀在镜像中运行。交互连接 Screen 时加 `-t`。

| Manager 命令                                                                                                                                                     | 直接运行                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cleanup`                                                                                                                                                        | `hive-cleanup --dry-run`                                                                                                                                              |
| `configure-claude`                                                                                                                                               | `configure-claude --verify`                                                                                                                                           |
| `screens`                                                                                                                                                        | `hive-screens --list`                                                                                                                                                 |
| `models`                                                                                                                                                         | `hive-models --tool codex --json`                                                                                                                                     |
| `close-linked-issues`                                                                                                                                            | `close-linked-issues --help`                                                                                                                                          |
| `tasks list`、`status`、`attach`、`resume`、`resume-all`、`stop`、`terminate`、`pause`、`unpause`、`alias`、`rename`、`cleanup-dry-run`、`cleanup`、`upload-log` | 运行已安装的 start-command 程序 `'$'` 并传入对应参数，例如 `'$' --status UUID`、`'$' --attach UUID --read-only` 或 `'$' --cleanup-dry-run`。参数详情见 `'$' --help`。 |

对于 `tasks backup-container` 和 `tasks cleanup-backed-up`，先找出已退出且退出码非零的任务。将 Docker 标签与 `'$' --status UUID --output-format json` 中的执行 ID 和会话核对。较旧的无标签容器要把准确的 Docker ID、会话和退出码与当前记录或保存的尝试记录对照。绑定挂载和卷单独备份。

即使设置了 `HIVE_MIND_KEEP_TASK_CONTAINER=never`，也必须先保存失败任务的工作。管理器在断网的临时容器中对私有导出文件运行 Git，为找到的每个工作区生成编号的 Git 包。`refs/hive-mind/backup/CONTAINER_ID` 指向保存未完成工作的提交，其两个父提交分别保留原本的本地 HEAD 和暂存树。干净的工作区直接保留 HEAD。管理器在空仓库中验证每个包。找不到工作区、写入中断或验证失败时会阻止删除。旧导出仍可读取，但清理前需要重新备份并验证。请将私有目录放在持久卷上并单独备份挂载点。`--reported` 也会在删除前在当前目录创建并验证备份。

如果主机 PATH 中没有启动器，请使用部署容器内的 CLI。将 ROOT_CONTAINER 和 UUID 替换为容器名和会话或执行标识符。审计只读取日志末尾的有限内容。缺少日志或投递未经确认时，结果仍不确定。

```bash
docker exec ROOT_CONTAINER hive-manager tasks health --audit
docker exec ROOT_CONTAINER hive-manager tasks lifecycle UUID
```

在审计结果中，通过 `receipts.recent[].launches` 或 `receipts.preview[].launches` 查找命令的会话和执行 UUID。每条回执最多显示六次启动记录。对照 `rows[].history[]` 查看各阶段耗时、清理结果以及启动等待超时前记录在 `prior` 中的错误。重启后，`/queue` 统计失败请求时会排除已有后续尝试的记录和待重试的请求。

通过 `probes.pending` 和 `probes.failures` 查看停滞的扫描以及最近最多 32 条按操作和会话记录的失败信息。经过的时间以查看时刻为准。审计最多读取八个机器人日志，每次尝试和每个日志最多读取 512 KiB。如果 `audit.coverage.incomplete` 为 `true`，请保存其余日志，重试前核对事件记录和正在运行的工作进程。仅凭日志中的命令无法确认它是否执行或成功。

```bash
task=FAILED_TASK_CONTAINER
backup="$PWD/failed-task-backup"
format='{{.Id}} {{.Name}} {{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}'
(
  set -eo pipefail
  umask 077
  mkdir -- "$backup"
  docker inspect --format "$format" "$task" > "$backup/identity"
  read -r id container status code rest < "$backup/identity"
  [ "$status" = exited ] && [ "$code" -ne 0 ] || exit 1
  docker export "$id" | gzip -n > "$backup/filesystem.tar.gz"
  tar -tzf "$backup/filesystem.tar.gz" >/dev/null
  (cd "$backup" && sha256sum identity filesystem.tar.gz > SHA256SUMS)
)
```

此操作将文件系统导出为扁平归档。挂载数据和任务日志需单独保存。要取得经验证的停止容器可写层及其执行记录与日志，请用 Manager 的[失败任务保存流程](hive-manager.zh.md#failed-task-preservation)。

删除前检查归档与容器身份。运行 `(cd "$backup" && sha256sum -c SHA256SUMS)` 和 `docker inspect --format "$format" EXACT_DOCKER_ID | diff - "$backup/identity"`，两项通过后再用 `docker container rm EXACT_DOCKER_ID` 删除已验证的停止容器。

以下模块可以脱离 Bash 启动器运行。在仓库中设 `source_path="$PWD/src"`。Linux 全局安装则设 `source_path=$(dirname "$(readlink -f "$(command -v hive)")")`。容器内运行时在容器内解析路径。按 [Manager 指南](hive-manager.zh.md#maintenance-and-diagnostics) 传入参数，包括审阅和应用参数。`--import` 预加载与启动器相同的终端凭据过滤器。

```bash
node --import "$source_path/hive-manager/lib/terminal.mjs" "$source_path/hive-manager/audit-config.mjs" --help
```

| Manager 命令                                              | `$source_path/hive-manager` 下的模块                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `audit-config`                                            | `audit-config.mjs`                                                             |
| `tasks report` 及事故、采集、分组参数                     | `task/report.mjs`                                                              |
| `tasks check-browser`, `check-uploads`                    | `task/check-browser.mjs`, `task/check-uploads.mjs`                             |
| `tasks recover-failed`, `recover-queue`, `repair-records` | `task/recover-failed.mjs`, `task/recover-queue.mjs`, `task/repair-records.mjs` |
| `archive-session`, `archive-sessions`, `archive-publish`  | `archive/session.mjs`, `archive/sessions.mjs`, `archive/publish.mjs`           |
| `archive-overview`                                        | `archive/overview.mjs`                                                         |
| `proxy-test`, `proxy-pcap`                                | `proxy/test.mjs`, `proxy/pcap.mjs`                                             |

<a name="telegram-mtproto-proxy"></a>

## Telegram MTProto 代理

使用部署的端口及状态目录。示例使用经典 MTProto。已有代理要保留 32 个十六进制数字的密钥。初始化时在新的状态目录运行 `(umask 077; openssl rand -hex 16 > "$proxy_state/secret")`，或以 `0600` 权限复制已批准的密钥。

```bash
port=443
proxy="$name-mtproxy-$port"
proxy_state="$state/mtproxy-$port"
proxy_image=mtproxy/mtproxy:latest
(umask 077; mkdir -p -- "$proxy_state")
# Initialize or import the secret before starting the proxy.
docker pull "$proxy_image"
docker run -d --name "$proxy" --restart unless-stopped --ulimit nofile=524288:524288 \
  --env WORKERS=4 --publish "$port:443" \
  --mount "type=bind,source=$proxy_state,target=/data" "$proxy_image"
```

用 `docker start "$proxy"` 启动现有代理。更新时拉取镜像，停止并重命名旧容器，再运行相同的 `docker run` 命令。新容器通过检查前保留旧容器。用 `docker stop "$proxy"` 停止，再用 `docker rm "$proxy"` 移除容器而保留密钥。用 `docker inspect --format '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$proxy"` 查看状态和重启策略，`docker port "$proxy" 443/tcp` 查端口，`docker logs --tail 100 "$proxy"` 看日志。

- **验证或连接**。在 Docker 主机上执行 `docker inspect --format '{{.State.Pid}} {{.NetworkSettings.SandboxKey}}' "$proxy"`。核对沙箱和 `/proc/PID/ns/net` 是否为同一网络命名空间。有进入权限时，运行 `nsenter --net="$sandbox" -- nc -z -w 5 149.154.161.144 8888`，再检查 `149.154.161.184 8888` 和 `91.105.192.110 443`。无法访问命名空间时将其视为不可用。客户端网络上运行 `nc -z -w 5 proxy.example.org "$port"`，再用已授权的 Telegram 会话验证代理传输文本、文档和照片。
- **采集**。运行 `(umask 077; sudo timeout --preserve-status --signal=INT --kill-after=5 15 tcpdump -p -n -i any -s 96 -c 10000 -w - tcp port "$port" > proxy.pcap)`。可以时用 `and host CLIENT_IP` 限定为一个客户端。
- **快照与比较**。私下记录 `docker inspect` 提供的镜像 ID、运行状态、重启策略和 ulimit，并记录进程数、`docker port` 给出的公开端口和 `sha256sum "$proxy_state/secret"`。用 `diff -u OLD NEW` 比较快照。从 Docker 读取进程数时只取 `WORKERS` 环境变量。
- **MSS 限制**。systemd 管理 IPv4 MSS 限制时，使用与 `docker.service` 绑定的 oneshot 单元。对 `ORIGINAL` 和 `REPLY` 两个方向使用 `iptables -w -t mangle -C FORWARD -p tcp --tcp-flags SYN,RST SYN -m conntrack --ctstate DNAT --ctorigdstport "$port" --ctdir DIRECTION -j TCPMSS --set-mss 1200` 检查规则。若规则缺失，把 `-C` 改为 `-I` 进行安装。设置 `RemainAfterExit=yes`，单元停止时用 `-D` 删除各条确切规则。启用前检查现有防火墙管理方式。[iptables TCPMSS](https://www.man7.org/linux/man-pages/man8/iptables-extensions.8.html)
- **私有连接链接**。将 `proxy.example.org` 替换为预定的公开 DNS 名称，在私有终端运行 `printf 'tg://proxy?server=proxy.example.org&port=%s&secret=dd%s\n' "$port" "$(< "$proxy_state/secret")"`。
