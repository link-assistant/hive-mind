# Hive Mind Manager (语言: [en](hive-manager.md) • zh • [hi](hive-manager.hi.md) • [ru](hive-manager.ru.md))

[Control Center 迁移操作指南](control-center/README.md)

`hive-manager` 可在本地部署主机、通过开发机的 SSH 或在 Hive Mind 镜像中运行，随 `@link-assistant/hive-mind` 一同发布。如需单独使用而不安装软件包，可下载脚本或将其传给 Bash。

```bash
npm install -g @link-assistant/hive-mind
hive-manager --help

curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash
curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --help
```

交互操作、重定向或反复使用时请保存文件，用 Bash 调用。将 `main` 换成发布引用或提交 SHA 即可固定版本。准备部署和基础 `deploy backup` 只需 Bash 和常规 Linux 工具。Docker 操作还需要部署主机有本地 Docker Engine 且允许访问。主机上的软件包维护需要 Node.js 和 Hive Mind 或 npm。[固定 CLI、主机软件包和镜像](#pinning-the-cli-host-package-and-image)

<a name="javascript-library"></a>

## JavaScript 库

在项目中安装 `@link-assistant/hive-mind`，在 Node.js 24.15.0 或更新版本中导入公共入口 `@link-assistant/hive-mind/hive-manager`。软件包附有 TypeScript 声明。仅导入入口不会执行命令、写文件或产生输出。

```js
import { HiveManagerError, previewTaskRecordRepair } from '@link-assistant/hive-mind/hive-manager';

try {
  const preview = await previewTaskRecordRepair({
    uuids: ['40950000-1111-4000-8000-000000000001'],
  });
  console.log(preview.outcomes);
} catch (error) {
  if (!(error instanceof HiveManagerError)) throw error;
  console.error(error.code, error.message);
}
```

| 函数                                            | 输入与结果                                                                                                                              | 对应 CLI                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `inspectTasks(tasks, { limit })`                | 按状态统计任务并汇总执行记录中的近期失败。                                                                                              | `tasks report [--limit NUMBER]`  |
| `groupTaskFailures(tasks, { limit })`           | 按后端、失败类型和退出码分组。两个报告函数默认 25 条，允许 1 至 1,000 条。                                                              | `tasks report --group`           |
| `inspectTaskWindow(tasks, { uuid, attempt })`   | 以 UTC 返回 `startedAt` 和 `finishedAt`。进行中的尝试结束时间为 `null`。                                                                | `tasks report --window UUID`     |
| `collectTaskEvidence(tasks, { uuid, attempt })` | 返回有长度限制的尝试日志摘要。两个选择函数省略 `attempt` 时均取最近一次尝试。                                                           | `tasks report --collect UUID`    |
| `previewTaskRecordRepair({ uuids, appFolder })` | 读取 start-command 的存储并检查运行中的 Docker 快照。对匹配 UUID 返回带容器名的 `eligible` 或 `ambiguous`。无合格快照则该 UUID 无结果。 | `tasks repair-records [UUID...]` |

将 start-command JSON 任务清单或现有快照中的 `executions` 数组传给检查函数。`collectTaskEvidence` 读取选定记录中的 `logPath`。只提供任务主机上的可信记录。记录修复预览需 start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 或 1.2.2 的可执行文件（`$`）及位于 `PATH` 的 Docker。`appFolder` 默认取 `START_APP_FOLDER` 或 `~/.start-command`。`uuids` 为空或省略时检查全部记录。

根据 `HiveManagerError.code` 处理无效选择（`INVALID_INPUT`、`TASK_NOT_FOUND`、`ATTEMPT_NOT_FOUND`、`TASK_WINDOW_UNAVAILABLE`）以及修复依赖或读取故障（`START_COMMAND_UNAVAILABLE`、`TASK_RECORDS_UNAVAILABLE`、`DOCKER_INSPECTION_FAILED`）。预览会报告歧义。只有 `tasks repair-records --apply` 在复核资格后接管快照并连接监视进程。部署配置、调度、事故通知和秘密由运营者管理。部署应用、接管及发布沿用既有 CLI 批准参数。

<a name="first-deployment"></a>

## 首次部署

准备持久化状态并启动设置容器。逐项登录，让每条命令都能使用终端。

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

如果在 Docker 主机仅做设置，运行 `curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --setup apply`。登录前使用 npm 或 Bun 安装，或先保存 Bash 脚本，以便命令能从标准输入读取答复。

Telegram 实例需创建私有环境文件，写入 `TELEGRAM_BOT_TOKEN`、允许名单和设置，或通过 `--bot-config` 使用现有私有 LINO 配置。Docker 环境文件接受字面的 `KEY=value` 行。LINO 格式见 [Telegram 机器人配置](../CONFIGURATION.zh.md)。绑定挂载的 LINO 文件应允许镜像内的 `box` 读取，同时在主机上限制访问。

```bash
hive-manager deploy --env-file ./telegram.env --dry-run apply
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

默认由 Telegram 主管队列。使用 `--use-orchestrator` 按需启动本地辅助容器，或设置 `HIVE_MIND_MASTER=orchestrator` 将 API 作为主进程。详见[任务调度](../ORCHESTRATOR.zh.md)。

要在 Telegram 旁运行受管理的 X 提及客户端，请参阅[实验性 X 机器人](../X-BOT.zh.md)。

选择 `--variant dind` 可让实例使用自己的 Docker 守护进程。嵌套状态存放在特权容器的专用 `<name>-dind-data` 卷中。普通部署默认用 Screen 隔离。需要主机 Docker 守护进程时选 `--docker-socket /var/run/docker.sock`。主机套接字会把守护进程的控制权交给实例。DinD 也可用这个选项透传主机镜像，并保留嵌套守护进程。[Docker 部署选项](../DOCKER.zh.md)

Manager 将 Git 身份保存在状态目录下的 `git/config`。如果从手动挂载主机套接字的部署迁移，旧的 `gitconfig` 文件可在初始化 `git` 目录时用于生成 `git/config`。后续部署保留托管配置。

用 `--image IMAGE` 选标签、摘要或兼容自定义镜像。`--no-pull` 使用已存在的镜像。若运行 Telegram 机器人之外的服务，可通过 `apply -- COMMAND ARG...` 传入启动命令。`deploy prepare` 不打断运行即可准备镜像。

DinD 和主机套接字实例使用任务镜像来运行 Docker 隔离任务。Manager 通过 `HIVE_MIND_DOCKER_ISOLATION_IMAGE` 传入完整引用。默认复用部署镜像，因此 DinD 镜像只存一次。部署使用 `latest` 等可变标签时，仅当镜像内置的发布标签仍指向同一镜像才固定该标签，例如 `konard/hive-mind-dind:2.49.0`。标签缺失时由 `deploy prepare` 和 `apply` 拉取。用 `--task-image IMAGE`、配置键 `task-image=` 或环境文件中的 `HIVE_MIND_DOCKER_ISOLATION_IMAGE` 选其他任务镜像。环境文件的 `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` 必须是 `2.49.0` 一类的标签，会与部署镜像所在仓库组合。带主机套接字的 DinD 只透传任务镜像。`io.github.link-assistant.hive-manager.task-image` 标签记录所选镜像。`deploy prepare`、`apply` 和 `update` 会拉取明确选择的引用，即使本地已有同名标签。部署本地镜像时配合 `apply` 或 `update` 使用 `--no-pull`。

<a name="migrate-persistent-bot-state"></a>

### 迁移机器人的持久状态

将主机的 `<state-dir>/hive` 以可写方式绑定到根容器的 `/home/box/.hive-mind`。仅挂载认证目录时，状态可能留在容器可写层。更换容器会丢失这些文件，主机 Docker 守护进程也无法将 `state/solve-locks` 映射到任务容器。`apply` 和 `update` 在切换前检查新容器。用相同名称和状态目录运行 `deploy doctor` 检查现有实例。

1. 等队列清空、任务结束后停止机器人。保留已停止的容器，私下备份整个主机状态目录。主机备份不包含容器可写层。
2. 选择权威数据源。`host` 复制状态目录下原有的 `state/`、`logs/` 和 `merged-pr-sweeper.json`。`container` 复制已停止容器内的整个 `/home/box/.hive-mind`。两处都有数据时，分别备份并离线核对。命令保留原件，若目标 `hive` 已存在，即使为空也会拒绝覆盖。备份后将其移开。若正确的数据已在 `hive` 中，跳过迁移。
3. 使用原部署配置和镜像。下面准备的本地镜像用于设置文件所有者。通过 SSH 操作时，在每个 `deploy` 前加 `--host HOST`，路径使用目标主机上的路径。

```bash
hive-manager deploy --profile ./instance prepare
hive-manager deploy --profile ./instance stop
# 备份后只执行一条迁移命令。
hive-manager deploy --profile ./instance migrate-state host
# hive-manager deploy --profile ./instance migrate-state container
hive-manager deploy --profile ./instance apply
hive-manager deploy --profile ./instance doctor
```

使用 Control Center 时，复制完成后用 [cc8679b](https://github.com/link-assistant/hive-mind-control-center/commit/cc8679b) 或更新版本的本地或远程部署脚本重新部署，沿用实例名和状态目录。重启无法更改挂载。检查失败时保留备份并恢复原容器。

在部署主机上替换实例名和已安装的任务镜像，检查最终容器并运行 DooD 解析器。应看到 `bind true` 和主机规范路径，源路径以 `/hive/state/solve-locks` 结尾，目标为 `/home/box/.solve-locks`。恢复队列前检查机器人健康状态。

```bash
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home/box/.hive-mind"}}{{println .Type .RW .Source}}{{end}}{{end}}' hive-mind
docker exec -i --user box hive-mind bash -c 'cd "$(dirname "$(readlink -f "$(command -v hive)")")" && node --input-type=module' <<'JS'
import { mkdir } from 'node:fs/promises';
import { resolveDockerIsolationMountSources } from './lib/docker/mount-namespace.mjs';
const source = '/home/box/.hive-mind/state/solve-locks';
await mkdir(source, { recursive: true, mode: 0o700 });
console.log(await resolveDockerIsolationMountSources({
  mounts: [{ source, target: '/home/box/.solve-locks' }],
  image: 'konard/hive-mind:latest',
}));
JS
```

<a name="profiles-and-remote-use"></a>

## 配置文件与远程使用

在目标上为每项部署建立独立配置。值按字面解析，相对路径以配置目录为基准。命令行覆盖项放在 `--profile` 之后。在目标上默认容器名为 `hive-mind`，状态目录为 `~/.hive-mind`。多个实例分别设置名称和路径。

```ini
name=hive-production
variant=dind
state-dir=./state
env-file=./telegram.env
```

用常规 OpenSSH 配置管理密钥、主机验证、DNS 和路由。Manager 向主机发送自己的 Bash 脚本和参数。基础 `deploy backup` 等 Bash 操作可在未安装 Hive Mind 的目标上运行。配置、状态、凭据和 Docker 服务都在目标，SSH 参数放到命令之前。

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf update
hive-manager --host deploy@hive.internal --jump gateway,edge-bastion deploy status
hive-manager --host hive-production --tty deploy --tty exec -- bash
```

在目标别名上设置 `ProxyJump`，配置 `ProxyCommand` 作为 SSH 传输代理，或使用已连接的 VPN。命令行的 OpenSSH 参数使用 `--ssh-config`、`--ssh-port` 以及可重复的 `--ssh-option`。交互式远程 Docker exec 在 `deploy` 两侧均传 `--tty`，管道或传输文件时均省略。[OpenSSH 客户端配置](https://man.openbsd.org/ssh_config)

<a name="pinning-the-cli-host-package-and-image"></a>

### 固定 CLI、主机软件包和镜像

从确定的 npm 版本安装运营者 CLI，或保存 Git 发布标签的脚本。每次 SSH 调用由运营端 CLI 提供 Bash 程序。主机维护通过 `HIVE_MANAGER_PACKAGE_VERSION` 固定具体版本，如 `2.48.0`。该值随 SSH 命令发送，无需配置 OpenSSH 环境转发。只有版本匹配且模块存在，目标端才使用已安装的 `@link-assistant/hive-mind`。否则 Node 维护通过 npm 请求并验证指定版本。Python 操作（包括 `deploy global-tools`、`deploy tool-services`、经审查的备份和包恢复）要求预装匹配版本。未固定时优先本机安装，npm 回退用 `latest`。npm 分发标签会随时间改变。

在运营端及目标安装后，验证两端与实际派发结果。`HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1` 在 stderr 报告使用的软件包名、版本及来源（已安装或 npm）。它通过 SSH 携带固定版本，标准输出仍可供脚本读取命令结果。

```bash
release=2.48.0 # Example host package version
hive-manager --version
ssh hive-production hive-manager --version
HIVE_MANAGER_PACKAGE_VERSION="$release" HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1 \
  hive-manager --host hive-production deploy disk --help
```

镜像单独选择，在配置中设置 `image=` 或用 `--image`。请用发布标签或摘要。已发布镜像含 Manager 封装和匹配 Hive Mind 软件包。`deploy tasks report` 等容器内命令使用容器自身的工具。主机固定版本只适用于主机维护。用 `hive-manager --host hive-production deploy exec -- hive-manager --version` 单独检查部署的软件包。

<a name="verifying-manually-installed-claude-code-and-stock-codex"></a>

### 验证手动安装的 Claude Code 和原版 Codex

运行时校验器接受能够报告有效 Claude
Code 版本标签的版本。标准任务镜像运行当前上游 Codex，选择
目录中可用的 GPT-6.3 Astra 或更新的 Astra 版本。明确指定原生存储路径时
使用已审查的原生适配器。手动安装时，安装
当前稳定的 `@openai/codex` 软件包并设置 `HIVE_MIND_ALLOW_STOCK_CODEX=1`，在
校验器和使用它的 Hive Mind 进程环境中启用该变量。

```bash
HIVE_MIND_ALLOW_STOCK_CODEX=1 node src/verify-agent-runtime.mjs
```

从 Hive Mind 的检出目录或软件包目录运行。Codex
必须解析到包管理器入口。标准
Codex 存储配合原版模式。配置审计接受已验证的软件包
原版目录树，或所选上游软件包产生的目录树。若以前的
安装留下不兼容的目录树，先停止 Codex 进程，再把
`skills/.system` 移出受影响的 Codex 主目录，让 Codex 重建。保留
`auth.json` 和 Codex 主目录的其余部分。

设置 `HIVE_MIND_AGENT_RUNTIME_DEBUG=1` 可定位失败的验证阶段。

<a name="headless-sign-in"></a>

## 无界面登录

`auth` 使用所选主机的当前账户，`deploy auth` 使用容器内的 `box` 账户。登录调用目标环境中的 Claude、Codex、GitHub 或 Antigravity CLI。GitHub 流还需 `gh-setup-git-identity`。Hive Mind 镜像自带这些工具。托管部署登录时使用与更新相同的配置或容器名，保证凭据留在状态挂载中。Antigravity 会打开交互式终端菜单。其他登录命令支持普通 stdin/stdout 的 SSH，也可经跳板。

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude
hive-manager --host hive-production deploy --profile ./hive/production.conf auth codex
hive-manager --host hive-production deploy --profile ./hive/production.conf auth github
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude status
hive-manager --host hive-production --tty deploy --tty --profile ./hive/production.conf auth antigravity
```

- **Claude**。在浏览器打开授权链接。把授权码粘贴到运行中的命令，出现提示时按 Enter。
- **Codex**。在 ChatGPT 安全设置或工作区权限中启用设备码登录。打开链接并在浏览器输入显示的验证码。命令等待批准。[Codex 身份验证](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)
- **GitHub**。在 [GitHub 设备激活页](https://github.com/login/device) 输入一次性验证码。命令还会在目标环境设置 Git 身份和 HTTPS 凭据。
- **Antigravity**。在 `agy` 菜单中选择登录方式。`auth antigravity status` 会查看 Google 账号的配额。在 Linux 上登录时，运行 `agy` 的环境需要 Secret Service 密钥环和 D-Bus。托管部署将设置和会话数据保存在状态目录下的 `antigravity` 子目录中。使用 `--provider antigravity` 将该目录纳入经审查的备份。对于单独的 Docker 工作容器，请在部署环境中设置 `GEMINI_API_KEY`，以便任务启动器将其传给容器。[Antigravity 身份验证](https://antigravity.google/docs/install/?tab=cli)

给登录命令附加 `status` 可检查选定环境。处理一次性代码时用私有终端。供应商原生命令和无 Manager 的部署见 [手动操作](hive-manager-manual.zh.md)。

<a name="updates-and-recovery"></a>

## 更新与恢复

```bash
hive-manager deploy --profile ./production.conf doctor
hive-manager deploy --profile ./production.conf prepare
hive-manager deploy --profile ./production.conf update
hive-manager deploy --profile ./production.conf rollback
```

每次更新使用同一个配置。Manager 在停止原容器前拉取并验证镜像、检查 Telegram 配置。启动失败时恢复原容器，替换成功时保留一个已停止的回滚容器。就绪由镜像健康检查判定，无健康检查时须连续观察到容器运行。检查运行中机器人的日志可发现服务问题。回滚切换容器，共享状态维持回滚时的状态。发布中断后运行 `deploy recover`，处理处于 `.candidate` 和 `.previous` 的容器。

`apply` 和 `update` 会保护运行任务的实例。拉取镜像前及停止容器前，Manager 以 `box` 身份用 `$ --list --running` 列出运行或暂停的 start-command 执行。还从 `/proc` 检查容器中无隔离运行的 `solve`、`hive`、`task`、`fix` 和 `review` 进程。如有任务则列出并以 75 退出，若无法检查则以 1 退出。`--wait SECONDS` 等待指定时长。`--force` 强制替换并列出被打断的工作。此检查不含机器人排队请求。等待时应用持有部署锁，但最后一次检查与停止之间机器人仍可接收任务。要先排空机器人，依次执行 `docker exec --user box "$name" hive-telegram-bot --drain`、`hive-telegram-bot --wait-for-idle` 后更新。排空状态停止接收新任务，新实例将未启动的请求重新排队。`hive-telegram-bot --status` 列出请求。镜像需要支持这些命令（#4143）。参见 `examples/redeploy-after-drain.sh`。

```bash
hive-manager deploy --profile ./production.conf --wait 3600 update
hive-manager deploy --profile ./production.conf --force update
```

主机没有多余磁盘或备份时，传 `--no-rollback` 或设 `keep-rollback=false`。新容器启动后，Manager 删除被替换的容器及旧 `.rollback` 容器，并尝试删除它们的镜像。新部署镜像和任务镜像会保留。Docker 仍会保留正被使用或拥有其他标签的镜像。在下次更新保留回滚容器前无法执行 `deploy rollback`。`--keep-rollback` 可覆盖配置。

接管现有 Docker 部署前，确认镜像变体、状态挂载、配置和启动命令。备份状态，若符合 `.hive-mind` 布局则让配置指向同一目录。替换前复制仅存在于旧容器中的状态。用 `hive-manager deploy --profile PROFILE --adopt --dry-run apply` 检查配置，删除 `--dry-run` 后继续。Manager 保存原容器 ID，供后续回滚及更新。需要重建 GitHub 凭据时运行 `hive-manager deploy --profile PROFILE auth github`。保留自定义卷及挂载可用 Compose。

<a name="maintenance-and-diagnostics"></a>

## 维护与诊断

每项软件包操作都可在本地和托管部署内运行。用命令的 `--help` 了解参数。

| 用途             | 当前终端                                  | 托管实例                                         |
| ---------------- | ----------------------------------------- | ------------------------------------------------ |
| 预览磁盘清理     | `hive-manager cleanup --dry-run`          | `hive-manager deploy cleanup --dry-run`          |
| 验证 Claude 设置 | `hive-manager configure-claude --verify`  | `hive-manager deploy configure-claude --verify`  |
| 审计代理设置     | `hive-manager audit-config`               | `hive-manager deploy audit-config`               |
| 列出 Screen 会话 | `hive-manager screens --list`             | `hive-manager deploy screens --list`             |
| 检查模型目录     | `hive-manager models --tool codex --json` | `hive-manager deploy models --tool codex --json` |
| 对账关联的问题   | `hive-manager close-linked-issues --help` | `hive-manager deploy close-linked-issues --help` |
| 检查任务记录     | `hive-manager tasks list --running`       | `hive-manager deploy tasks list --running`       |

`deploy status` 汇总实例，`deploy logs` 接受 Docker 日志参数，`deploy doctor` 检查空闲空间、Docker 和软件包运行时。`deploy disk` 限量统计主机和任务存储，`deploy diagnose` 查看资源、退出状态和 OOM。`deploy start`、`stop` 和 `restart` 管理选定容器。systemd 主机上 `deploy docker-service status` 检查守护进程，`deploy docker-service start` 启动。`deploy reboot --confirm` 需要主机权限，会请求重启。`audit-config --repair` 修复 Hive Mind 全局代理设置，并隔离受支持的额外配置。

<a name="profile-scoped-auto-fix"></a>

### 按配置执行自动修复

在 Linux Docker 守护进程的主机上用 Node.js 24.15.0 或更新版本 和本地 Unix 套接字运行 `deploy auto-fix`。主机和现有部署需用同一 Manager 版本。任务检查以 `box` 用户运行。Docker 任务恢复需要从该实例访问任务守护进程及存储。修复记录需要 start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 或 1.2.2。应用与状态检查以 root 使用 `flock`。可选的守护进程启动需要 systemd 和默认套接字。照常传部署配置和 OpenSSH 路由参数，配置在选定主机读取。

预览以 JSON 返回，读取主机运行时长、有限的日志计数和 Docker 状态。检查内存以及主机、部署状态、回执和守护进程文件系统的可用块和 inode。它从执行存储盘点任务，报告已观察到的监视进程与已记录的连接，以及缺少记录的活动 Docker 容器。监视观察是即时检查。执行中记录若未发现监视进程，需要运营者复核。现有任务容器和监视进程会保留。

每次运行传入策略。默认自动修复只观察。可选变更按以下顺序处理。

1. `--start-docker` 允许启动未运行的 systemd Docker 服务，`--start-instance` 允许启动现有的停止容器。若后续阶段看不到，两次启动应各自批准。启动后再次预览新增的操作。
2. `--cleanup-preview UUID` 批准此配置与容器实例上最近一次已完成 `deploy cleanup --scoped --instance-only --dry-run` 预览所列的文件。范围只含所选实例可写层中的合格 APT 缓存。工作进程删除前检查内存并复查文件身份。纳入 UUID 前检查状态和预览文件。用 root 执行此预览以读取私有清理回执。
3. 对可安全修复的脱离终端续跑记录，逐个传 `--repair-record UUID`。自动修复复查运行中的容器，发现已有监视进程便跳过。批准前用 `tasks status UUID` 查看当前尝试。
4. `--recover-limit COUNT` 最多检查 10 项已确认内存故障的首次重试。已知 Telegram 别名失败或之后的合格尝试用 `--recover-execution UUID --recover-attempt NUMBER [--max-resumes COUNT]`。恢复跳过活动、暂停、机器人仍跟踪、有监视进程或已被取代的失败。每次启动前复查停止容器归属及快照空间。回执记录接收续跑及尝试编号。用 `deploy tasks status UUID` 查看最终退出状态。

预览与应用使用同一组策略参数。使用批准摘要前查看 `phases`、`blockers` 和 `actions`。批准为 null 表示没有拟变更。摘要绑定部署、启动和已审查的变更。应用前重新计算计划，并逐项确认实例及资源。一个恢复项被阻塞时仍可能有其他合格操作。应用完成后也要核对全部阻塞项。

```sh
hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2 --apply sha256:PLAN_SHA256
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status --run RUN_UUID
```

应用返回运行 ID，工作进程继续在主机上运行。它按实例名独占加锁，并在 `/var/lib/hive-manager/auto-fix/<name>/` 保存持久的私有回执。SSH 断开后先查状态。工作进程或主机中断后，`interrupted` 回执中标为 `running` 的操作可能已生效，`uncertain` 回执表示变更无法确认。用实际状态核对 Docker 身份、清理任务、执行尝试和监视进程，再生成新预览并带 `--after-interruption RUN_UUID` 应用。已完成操作留在原回执中。重交最新已完成的摘要会返回原回执。

若回滚时可能需要还原状态或缓存，修复或清理前保留部署备份。确认不会中断活动工作后可明确停止已启动实例。共享主机上的守护进程变更单独审阅。执行修复后，应在其运行期间保留对应监视进程。用保留的任务容器和历史记录排查续跑问题，必要时使用已有暂停或停止流程。清理删除经批准的缓存，可从备份恢复或重新生成。

调用方负责选择主机、策略、日程与事故目的地。事故发布单独通过下文的单项或批量命令批准。部署主机的 JavaScript 调用方可从 `@link-assistant/hive-mind/hive-manager` 导入 `previewAutoFix(options)`、`applyAutoFix(options, approval, { afterInterruption })` 和 `getAutoFixStatus({ name }, { runId })`。

<a name="scoped-tool-maintenance"></a>

### 限定范围的工具维护

每项操作默认预览，并将 JSON 回执写到 stdout。调度器或事故报告需要时可保存回执。确认计划后在操作后加 `--apply`。

```bash
hive-manager deploy --profile PROFILE update-dependencies gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --apply gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --all
```

依赖管理在目标部署内以 `box` 运行 Bun。优先使用 `BUN_INSTALL_GLOBAL_DIR`，否则用 `BUN_INSTALL` 或 `~/.bun` 下的全局目录。预览显示 Bun 提议的版本。应用前将现有的 `package.json`、`bun.lock` 和 `bun.lockb` 备份至 `~/.hive-mind/state/tool-maintenance/dependency-backups/`。回执包含备份路径、前后版本、校验和及 Bun 输出。失败时保留备份。回滚时在原 Bun 全局目录还原清单和锁文件格式，删除更新失败时生成且原校验和为 null 的锁文件，按还原文件重新安装。目录应保存在部署的持久状态挂载中。

另两项操作在 Linux Docker 主机以 root 执行，需要已安装 Manager 和 Python 3.11+。SSH 连接用 `--host` 选择获授权的 root 目标。`tool-services` 还需 Linux pidfd。

```bash
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json --apply
hive-manager deploy --profile PROFILE tool-services --tools codex,claude
hive-manager deploy --profile PROFILE tool-services --tools codex,claude --apply
```

允许名单保存在 Docker 主机。部署配置可使用相对于配置文件的 `tool-policy=stage-tools.json`。`codexMcp` 和 `claudeMcp` 对象分别将批准的名称映射到对应工具的完整注册值。此示例用公开的 Control Center 参数为两种工具批准 Playwright。

```json
{
  "codexMcp": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  },
  "claudeMcp": {
    "playwright": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  }
}
```

空允许名单用 `{}`。执行 Hive Mind 任务启动策略的部署还要满足该策略才能接纳任务。共享主机各部署的 root 和系统层策略应一致。审计包含机器人用户、机器人 root、主机 root 的主目录，以及主机和部署的托管 Codex 与 Claude 配置。保留原版 Codex 系统技能、凭据、会话历史、任务配置及托管权限限制。应用时把原配置和移走的扩展记录在 `/var/lib/hive-manager/tool-maintenance/quarantine/` 的 root 专用隔离区。单文件绑定的配置就地改写。发现漂移或不安全配置时，审计非零退出。仍有违规时，应用同样失败。

服务清理选择已知的托管 Codex app-server、更新器和孤立的 Claude 浏览器辅助进程。加 `--include-host` 还可考虑主机上的适用进程。回执列出活动或未分类任务、前台工具、控制终端、属主及子进程等阻塞因素。直接读取 start-command 的当前存储，不对账或刷新缓存。发信号前检查部署身份、任务状态和确切进程。先停更新器，再向合格进程发送 SIGTERM，必要时复查后发送 SIGKILL。

部署和主机包支持这些操作后，Control Center 调度器可切换依赖、全局工具和服务维护命令。切换前在预发环境对照 JSON 预览与现有运行手册，检查备份、保留范围和服务阻塞项。固定镜像的重新部署会恢复其中固定的依赖。[队列工作分类](../../tests/queue-work-accounting-4021.test.mjs) 在接纳任务时扣除空闲守护进程。

在 `tasks status ID`、`tasks stop ID` 和 `tasks report --collect ID` 中可使用会话 UUID、执行 UUID、仓库 URL、议题 URL 或拉取请求 URL。URL 按 UUID 顺序选择所有匹配任务，只停止活动任务。可选 `--output-format json`、`text` 或 `links-notation`。JSON 对 URL 返回数组，对 UUID 返回单个对象。确认任务退出前请检查 `launchPending` 和 `stopPending`。

对于 Docker，`tasks stop ID --stop-timeout 2` 会在两秒后强制终止。默认等待三秒，可用 `HIVE_MIND_STOP_TIMEOUT_SECONDS` 设置，最长 60 秒。使用 `--force` 立即终止。在 Telegram 中，`/stop URL` 停止任务，`/stop URL --force` 要求立即终止，单独使用 `/stop` 暂停在聊天中接收任务。

等待中的 Codex 任务共用登录文件旁的登记表。登录变更、定期配额检查和重置时间都会触发访问验证。退出登录会删除共享凭据。如果存储的登录信息通过验证，但守护进程仍提示授权已撤销，请保留新凭据，执行 `codex app-server daemon restart`，重新打开客户端并验证访问权限。参见 [Codex #69820](https://github.com/openai/codex/issues/69820) 和 [#54184](https://github.com/openai/codex/issues/54184)。

`tasks report` 统计状态并以 JSON 列出近期失败、退出和内存证据。`tasks attach ID --read-only` 跟随活动任务，`tasks resume ID` 重启存储的执行，`tasks resume-all` 对账运行记录和监视进程。`tasks cleanup-dry-run [ID]` 预览过期记录或容器清理，`tasks cleanup [ID]` 执行清理。`tasks alias` 与 `tasks rename` 调整任务名称，`tasks upload-log ID` 启动脱敏上传。支持哪些参数取决于已安装的 [start-command](https://github.com/link-foundation/start)。

使用 `tasks list --limit NUMBER` 以所选格式显示最新记录。Hive Mind 镜像使用原版 start-command 1.2.2。对于 1.2.1，请使用下方的兼容脚本保存恢复后的容器启动时间。使用 start-command 1.0.4 或 1.1.0–1.1.2 时，本地启动进程退出后，`tasks status`、`$ --status` 和 `$ --list` 会修复仍标记为启动中的记录。查询会核对 Docker 的执行和会话标签、容器身份及起止时间，然后在持有存储锁时保存退出码和时间戳，并清除 `launchPending`。如果启动进程仍在运行、Docker 无法确认容器已退出、记录发生变化或锁被占用，查询会保留原记录。

1.1.0–1.1.2 在每次轮询时将删除和暂停状态记入日志，无需获取执行锁。读取时立即可见，下次写入时会合并到执行记录中。1.0.4 在存储繁忙时跳过写入。Links 镜像使用单独的锁。Docker 启动器会在停止容器前重试获取写锁。如果最终保存也失败，后续查询可根据停止凭据核对已删除容器的启动记录。使用 `START_DEBUG=1` 输出诊断信息。遇到 `LAUNCH_PERSISTENCE_FAILED` 时，可用会话或执行 ID 运行 `tasks report --incident ID`，同时查看锁错误和 Docker 退出状态。

如果在独立主机上用 npm 安装了 start-command 1.0.4 或 1.1.0–1.1.2，请从已安装的 Hive Mind 软件包应用同一补丁。该脚本也为 0.48.0 和 1.0.0 至 1.0.2 提供早期的清理和退出证据修复。

```bash
npm_root="$(npm root -g)"
bash "$npm_root/@link-assistant/hive-mind/src/hive-manager/task/apply-start-command-fixes.sh" "$npm_root/start-command"
```

删除失败 Docker 任务容器前，先运行 `tasks backup-container CONTAINER --output NEW_DIRECTORY` 保存，再用 `tasks cleanup-backed-up NEW_DIRECTORY` 预览删除。把批准摘要传给 `--apply SHA256`，校验备份及身份后只删除确切停止容器。旧容器无任务标签时给备份命令加 `--execution UUID`。Manager 核对记录中的容器、会话和退出码。用 `deploy tasks` 时，选择持久挂载上空间充足的目录。私有备份是扁平导出，用 `tar -tzf NEW_DIRECTORY/filesystem.tar.gz` 检查。另行保存挂载数据和任务日志。[Docker export](https://docs.docker.com/reference/cli/docker/container/export/)

<a name="host-storage-reporting-and-cleanup"></a>

### 主机存储统计和清理

`hive-manager deploy disk` 报告容量及 inode、镜像和卷、部分守护进程元数据、主机目录，以及各容器可写层及日志，包括暂停和停止的任务。在 `disk` 前传 `--name` 和配置，便于匹配机器人的 start-command 记录及 issue 或 PR 链接。直接读执行存储，上限 16 MiB。`--budget SECONDS` 设置总测量时间，默认 60 秒，最多 180 秒。JSON 中 `null` 表示不可用，原因在 `issues`。层和卷测量需在有存储读取权限的 Linux 守护进程主机执行。`disk --docker-summary` 提供 Docker 自身的详细统计。

限定清理在 Linux 守护进程主机以 root 执行。需要 Node.js 24.15.0 或更新版本、本地 Docker Unix 套接字和 `flock`。要删除任务文件，任务需有 Node.js 24.15.0 或更新版本、经验证的 overlay 可写层及可验证的 cgroup v2 freezer。工作进程扫描前核验固定的 disk-space-saviour 归档，每次处理一个范围。

```sh
hive-manager deploy cleanup --scoped --dry-run
hive-manager deploy cleanup --scoped --status
hive-manager deploy cleanup --scoped --apply PREVIEW_ID
hive-manager deploy cleanup --scoped --status
```

默认只预览，应用前核对完成状态和 `previewFile`。应用重新扫描，只处理仍与预览吻合的批准文件。跳过暂停和停止的任务、挂载数据、Docker 与 containerd 存储、检测到的活动文件和只在镜像中的文件。目录所有权保留。主机工作进程加锁，并在 `/var/lib/hive-manager/scoped-cleanup` 记录状态。SSH 中断后重连并检查 `--status`。压力导致的停止、工作进程中断或部分应用均需重新预览。限值包括主机可用内存 1,536 MiB、Docker 守护进程 RSS 上限 2,560 MiB，以及受限工作进程或守护进程 cgroup 的 256 MiB 余量。采用估算前查看每个范围的实际结果。

<a name="failed-task-preservation"></a>

### 保存失败的任务

守护进程主机上的停止 overlay 容器以 root 用 `hive-manager deploy tasks preserve-layer CONTAINER --output NEW_DIRECTORY` 保存，旧的无标签容器需传 `--execution UUID`。私有回执包含原生可写层 tar、数字属主、权限、ACL 和扩展属性，原容器事实，匹配的执行记录、任务日志及保留的 Docker stdout/stderr。按 `container.json` 的挂载清单另存挂载数据。如果需要结合底层文件系统解释层内容，请保留原镜像。层归档可能包含 whiteout 和 overlay 元数据，恢复工具必须理解 overlay。

用 `hive-manager deploy tasks cleanup-preserved NEW_DIRECTORY` 验证文件及当前容器身份。向 `--apply SHA256` 传预览批准摘要，只删除该停止的容器。需要扁平文件系统导出时用 `tasks backup-container`。

默认情况下，`deploy disk` 和 `deploy tasks preserve-layer` 从所选部署读取任务记录。使用 `--local-records` 可明确选择守护进程所在主机的记录。部署读取失败时不会自动切换。删除前会检查可写层中新增或修改的文件。如有变化，请在新目录中重新保存。删除结果不确定时，重试前请核对完整的容器 ID。

`tasks recover-failed` 预览已确认内存耗尽的脱离终端 Docker 任务首次重试。跳过活动或暂停的任务组、仍被 Telegram 跟踪的任务、执行工具记录的人为停止及已被成功结果取代的失败。重启后让机器人先对账，再用 `tasks status UUID` 查看最新尝试。

根据执行 UUID 和失败尝试编号选择退出 127 的 Telegram solve 别名或后续确认的内存故障。依部署策略选 `--max-resumes`，默认 1，最多 10。自动重启计入限额。示例审查第二次尝试并允许再试一次。

```bash
hive-manager tasks status UUID
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2 --apply --wait 60
```

`snapshot` 返回停止容器的可写层字节、所需字节（两倍层大小加 10 GiB）和镜像存储文件系统中的最小可用字节。应在能看到本地 Docker 存储的位置执行，部署内的守护进程用 `deploy tasks`。`--apply` 在交给 start-command 前复查尝试、容器和空间余量。别名恢复用原参数和别名工具选择启动 `solve`。若日志末段有工具会话 ID，则替换过期的 `--resume`。`--wait SECONDS` 跟踪实际启动的尝试，若重试阻塞、失败或未完成则非零退出。

需人工审核的历史记录保留部署的 [Control Center 恢复及报告手册](https://github.com/link-assistant/hive-mind-control-center/issues/1)。处理前检查原生预览和 `tasks status`。

`tasks check-uploads` 采样 Linux 同用户的上传及脱敏进程。默认检查运行至少 30 分钟、三秒内平均占单 CPU 至少 80%、没有观察到 I/O 进展的进程。`--terminate PID` 复核身份与进展后向选定进程发信号。

Docker 脱离终端的续跑正在执行、记录仍为较早结束的尝试时用 `tasks repair-records [UUID]`。预览核对确切标签、启动时间、快照和原命令。用 `--apply` 接管合格快照并连接完成监视进程。支持 start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 或 1.2.2 的执行存储。记录已标为运行时用 `tasks resume-all`。

`tasks report --group` 统计重复失败，包括之后成功的任务曾有的失败，并按后端、分类和退出码分组。`tasks report --incident UUID --attempt NUMBER --destination OWNER/REPO` 预览单个确认故障的事故，默认最近尝试。故障属于现有开放问题时加 `--follow-up ISSUE_NUMBER`。审阅 JSON 后用 `--publish REVIEW_DIGEST` 创建问题或发布批准的评论。报告含执行 ID、时间、后端、退出状态和分类。需要日志可另用 `tasks upload-log ID` 上传。

启动器报告 `LAUNCH_PERSISTENCE_FAILED` 表示 Docker 已启动容器，但启动器未能保存执行记录。管理器将会话和对应的执行合并计数，归入 `launch-persistence-failed` 组。使用 `--collect` 或 `--incident` 时可提供任一 UUID。有执行记录时，两个 UUID 都指向同一次尝试。即使只有会话记录且没有退出码，也可以预览启动失败的事故报告。

证据包括启动警告，有日志时还包括 `zeroTurns` 标记。如果启动已停止、阻塞式启动门未放行，且没有命令执行的迹象，报告还会设置 `taskNeverStarted`。带超时的启动门可能自行放行。事故预览只包含已知的警告字段和可识别的数据库锁错误，省略其他诊断文本。

`tasks report --group --by-signature` 也按 solver 已知结果分组，如空仓库、工作区有修改、重启次数用完或 Codex 输出上限。每次尝试读取末尾最多 512 KiB。证据不足以判断原因时，返回没有签名的组。

`tasks report UUID [--attempt NUMBER]` 是 `tasks report --collect UUID [--attempt NUMBER]` 的简写，检查所选尝试日志最多 4 MiB。报告失败特征、快速成功、重试及重连计数，以及重复命令、MCP 调用或消息。输出包含计数和分类，省略原日志行。收集历史记录需要已存日志偏移量来区分尝试。

重复失败时用 `--routes /path/to/routes.json` 代替 `--follow-up`。文件由运行命令的环境读取，用 `deploy tasks` 时放在容器内。从 `tasks report --group` 复制 `backend`、`kind` 和 `exitCode`，填入所选目标仓库的问题号。按特定原因路由时还可从 `tasks report --group --by-signature` 复制选填的 `signature`。

```json
[{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }]
```

路由到开放问题会预览评论，无匹配则预览新问题。`--collect` 中可选的 `signature`（如 `codex-oom` 或 `stream-close-timeout`）优先于仅匹配组。Docker 因信号退出时，在主机核查该尝试的日志关联后加 `--host-signature NAME`。报告包含选定关联，并可按其签名路由。审查后修改问题或预览证据会令摘要失效。

用 `--reconcile` 检查历史报告，核对所选仓库问题和评论中的准确执行与尝试标识。提供 `--legacy-ledger FILE` 还可检查 Control Center 的 `auto-fix-reports.json` 导出。对账预览不产生发布摘要。

```bash
hive-manager tasks report --incident UUID --attempt 2 --destination OWNER/REPO \
  --routes /path/to/routes.json --reconcile --legacy-ledger /path/to/auto-fix-reports.json
```

路由指向关闭的问题时，预览链接该问题，并对照关闭时间与已安装 Hive Mind 版本的发布时间。审查其他版本用 `--installed-version VERSION`。在发布后关闭可能说明部署还没拿到修正，发布时或之前关闭表示可能回归。可用下文批量流程审查并批准合格回归问题。已报告的尝试会返回现有 GitHub URL。

<a name="incident-batch-planning-and-publication"></a>

### 批量事故规划与发布

用 `$ --list --output-format json` 保存执行快照，日志留在保存执行记录的机器上。选择文件可指定固定的完成时段，也可列出确切的执行 UUID 和尝试编号。

```json
{
  "window": { "from": "2026-11-20T00:00:00Z", "to": "2026-11-21T00:00:00Z" },
  "installedVersion": "2.48.0",
  "limit": 20
}
```

时间窗口含下限、不含上限，也可加入 UUID 的 `executions` 数组。指定确切尝试时用 `"attempts": [{ "uuid": "12345678-1234-1234-1234-123456789abc", "attempt": 2 }]` 代替 `window`。记录运行该尝试的版本。精确选择可覆盖 `installedVersion`，信号类 Docker 退出还可附上 `deploy diagnose` 中已审阅的 `hostSignature`。默认 20，最多 100 条。范围太大时，缩小窗口再保存计划。

```bash
umask 077
hive-manager tasks report-batch plan --records executions.json --selection window.json --output preview.json
```

默认计划为仅属主可读的本地文件，不含发布摘要。省略 `--records` 时读取当前执行存储。计划包含已确认的非零退出，也包含后来成功的任务的失败历史。每项最多读取保存偏移区间内 512 KiB 的日志，只保留分类和计数。计划和报告不包含原日志、命令及对话。

GitHub 对账需策略文件指定目标仓库、预期可见性和允许操作。`allow` 数组为空时仅可审阅。开放路由可生成 `comment`，无匹配尝试可生成 `create-issue`，合格的已关闭路由可生成 `regression-issue`。按单项报告规则从失败组加入路由。报告默认含可用失败签名。设 `includeLogEvidence` 可将限量日志的汇总证据加入外发报告。

```json
{
  "destination": "OWNER/REPO",
  "visibility": "private",
  "allow": ["comment", "create-issue"],
  "routes": [{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }],
  "includeLogEvidence": true
}
```

```bash
hive-manager tasks report-batch plan --records executions.json --selection window.json \
  --policy policy.json --legacy-ledger auto-fix-reports.json --output reviewed.json
hive-manager tasks report-batch apply --plan reviewed.json --approve REVIEWED_DIGEST \
  --legacy-ledger auto-fix-reports.json
```

从 `reviewed.json` 审阅每项操作、目的地及正文后，把 `sha256:` 摘要复制到应用命令。可选清单是 Control Center `auto-fix-reports.json` 的只读导出。规划时若使用清单，应用时再传当前清单。去重依赖目的地、GitHub 问题与评论中的确切执行和尝试标识、历史清单及 Manager 状态目录的回执。

已关闭路由会显示所记发布版本的发布日期及问题关闭日期。关闭在发布之后或任一日期缺失时，暂停报告，等人工审核。关闭在发布当日或之前可能表示回归。要批准相关的新问题，将 `regression-issue` 放入策略后检查新计划。写入前会重新核对路由及发布证据。

批准的计划与 Manager 状态目录共同保留，便于重试。批次回执在 `HIVE_MIND_STATE_DIR` 或 `~/.hive-mind/state`，同目标仓库的计划共用。部分成功后停止时，以同一计划和摘要重跑。命令复用已确认回执，并以确切标识核对丢失响应的写入。未确认写入会阻塞该尝试及后续动作。直接检查问题或评论，在标识可见后重新应用。如果授权运营者确认 GitHub 未接受写入，可只把特定待定记录移至私有备份后重试。保留所有已确认回执。

Control Center 集成可从 `@link-assistant/hive-mind/hive-manager` 使用 `planIncidentBatch` 和 `applyIncidentBatch`。计划与策略保存在拥有执行记录的部署内，各批量发布程序共用一个状态目录。

<a name="telegram-queue-recovery-review"></a>

### 审核 Telegram 队列恢复

重启后将前后两份详细日志保存到私有目录。重启前后用 `deploy logs --timestamps`、`--until` 和 `--since`。两份文件都须包含初始化队列的日志行。机器人完成对账后执行 `tasks recover-queue --previous previous.log --current current.log`。将候选项与实际队列、执行记录和依赖状态核对。

检查 `pending` 和 `unresolved` 两个列表。后者列出 ID 冲突和可能使用其他 ID 的匹配项。即使文本相同，也可能是不同的请求。再次执行前请逐一核对持久化的接收记录。仅凭日志预览无法确认恢复是否完整。

原请求留在获授权的聊天或受限本地副本中。本地复审时带 `--include-commands` 重新运行，保存输出时用 `umask 077` 创建文件。把匹配文本与原消息对照，并向请求方核实目标、工具、参数、提示和预期依赖。原文丢失或有歧义时，从授权聊天找回，或请请求方确认完整请求。通过该聊天只提交一次，并确认进入队列或执行存储。事故报告只使用执行及尝试标识和脱敏证据。原请求及队列日志限于受限审核资料。

在 Linux Docker 主机上，`deploy docker-service live-restore` 检查守护进程不可用时容器能否继续运行。在带 `jq` 和 `flock` 的 systemd 主机，以 root 使用 `--apply`。命令验证并备份 `/etc/docker/daemon.json`、重载 `docker.service`，再核对运行中的守护进程。设置未生效即恢复旧文件。[Docker 实时恢复](https://docs.docker.com/engine/daemon/live-restore/)

目标帐号有 systemd 日志权限时，用 `deploy diagnose --since '1 hour ago'` 纳入有限的 Docker 服务及内核内存错误历史。托管容器或守护进程离线时仍可读日志。在运行中实例可用 `deploy diagnose --task UUID --attempt NUMBER`，以选定任务时间窗限定两次查询。每次最多 80 条，返回与任务重叠的事件。完成的尝试结束附近，如有 Docker 停启事件，则关联为 `daemon-restart`。有 `jq` 和上次启动日志时，如记录关机则识别 `host-reboot`，日志突然终止则可能是 `host-reset`。用于事故前复核事件和日志完整性。Linux 运行实例用 `deploy diagnose --resources` 可查看主机提供的 cgroup v2 内存、CPU、压力及 PID 计数、线程等待、有限的浏览器进程表和共享内存。

排查阻塞的浏览器或代理进程时，用 `deploy exec -- ps -eo pid,comm` 取容器内 PID，再用 `deploy diagnose --process PID`。命令在样本前后记录读写字节及操作次数、当前系统调用和 Unix 流套接字排队字节。在所选容器内以 `box` 执行。套接字队列经 Python 3 使用内核诊断接口。内核或容器无法提供的数据会明确标记。独立任务容器用 `deploy --name TASK_CONTAINER diagnose --process PID` 选择。

在相同 Linux 进程命名空间中，以浏览器用户运行 `tasks check-browser PID` 采样无头 Chromium 树。所选守护进程中的任务容器用 `deploy --name TASK_CONTAINER tasks check-browser PID`，DinD 的子容器用 `deploy exec -- docker exec --user box TASK_CONTAINER hive-manager tasks check-browser PID`。加 `--transcript SESSION.jsonl` 检查关联 Claude 会话中的空闲高 CPU Playwright 浏览器，含近期子代理调用。批准要求完整且有界的记录。`--detached` 检查是否由 init 接管。审阅活动后用 `--terminate sha256:HEX` 和该浏览器的批准值。Manager 重采样，进程和证据仍匹配才发 SIGTERM。关闭浏览器会丢弃其打开的页面。

软件包维护命令使用 Hive Mind 的终端凭据过滤器。`deploy logs`、`deploy exec` 和备份流会携带原服务输出，分享前检查。

`archive-session FILE` 向 stdout 写出脱敏副本。`archive-sessions --repo OWNER/REPO --output NEW_DIRECTORY` 查找不活跃的 Claude 与 Codex 会话、验证源仓库公开，并准备脱敏文件和清单。归属依据 Codex 元数据和 Claude 的检出来源。没有独立工作目录的 Claude 子代理继承父会话仓库。`--only claude` 或 `--only codex` 只导出一种格式，默认最多 20 条。`--min-age MINUTES` 复用调度器的会话和附件空闲阈值，默认自修改后 10 分钟。仅在可确认会话已结束时缩短。超过 40 MiB 的记录通过流脱敏，按记录边界切成最多 40 MiB 的编号 JSONL 分片，整组共用一个清单项和修订标记。超过上限的单条记录会按工具写到 stderr，并在清单中标为 `omissions.oversized-record`。批次容量等其他限制在 `omissions`。安装 Conversation CLI 后加 `--lino`，可为每份记录或分片生成 Links Notation 副本。会话可能含个人或专有信息，发布前审阅文件。[Conversation CLI](https://github.com/link-assistant/conversation/tree/e548823507862f237ce58cb2915bf336f29a725c)

`--tool-results` 纳入已准备记录关联的脱敏 Claude 附件。仅选择不活跃的常规 `.txt`、`.log`、`.json` 和 `.jsonl` 文件，每个最多 4 MiB，每次导出合计最多 100 个或 40 MiB 输入。

```bash
( umask 077; hive-manager --host hive-production deploy archive-session /home/box/.claude/projects/example/session.jsonl > session.redacted.jsonl )
hive-manager archive-sessions --repo link-assistant/hive-mind --output ./session-review --tool-results
```

`archive-publish` 列出确切的待提交文件，返回绑定目标可见性和默认分支的审阅摘要。检查全部文件后带 `--apply` 传摘要，发布单个常规 Git 提交。目标需已有默认分支，且配置的 Git 身份及凭据可推送。推送前 Manager 复查源可见性并扫描文件。暂存时去掉能识别的身份文件内容，并排除 Control Center 已知暴露涉及的仓库。每次最多一个清单和 300 个产物，总计 256 MiB，单个 64 MiB。编号 JSONL 分片上限 40 MiB，必须审阅并仅发往私有目标。

```bash
hive-manager archive-publish ./session-review --destination example/session-archive
hive-manager archive-publish ./session-review --destination example/session-archive --apply REVIEW_DIGEST
```

要创建带初始分支及 README 的目标，用有建库权限的 GitHub CLI 凭据运行 `hive-manager archive-publish --initialize --destination example/session-archive --visibility private`。需要时明确选 `public` 或 `internal`。

有积压或定期准备批次时用 `archive-sessions --published-in example/session-archive`。Manager 读目标的来源 Git 索引，不下载旧会话日志。跳过导出选项及所选附件相同的已发布修订，使批次能够前进。修改后的记录或附件可重导出。修订索引和审阅归档由同一 Git 提交发布。

cron 或 systemd 定时器可用 `archive-sessions --repo example/project --publish-private example/session-archive`。默认暂存最多三个新修订，扫描残留凭据及身份信息，推送前确认目标仍私有，之后去除临时文件。以拥有会话目录且可用 Git、GitHub 访问目标的用户执行。每个源仓库单独调度。使用现有目标时保留已有归档，Manager 按自己的索引计数。

调度器报告 `review-required` 时，用定时命令相同的选项准备批次。`--published-in` 会跳过已有索引的私有归档修订。

```bash
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./numbered-review
hive-manager archive-publish ./numbered-review --destination example/session-archive --private
```

审阅列出的文件，带 `--apply` 传入返回的摘要来发布批次。之后调度器可通过标记跳过编号修订。

将 `--known-secrets-file /path/to/private-literals.txt` 传给 `archive-sessions`，以便按来源脱敏。沿用该来源的调度器字面值设置，文件留在归档外，只允许调度账户读取。每行一个 UTF-8 字面值，忽略两侧空白和空行，正则字符按字面匹配。使用此设置的批次在 `archive-publish` 的预览及应用阶段需使用同一份字面值。有额外字面值时，审阅发布及定时发布均需私有目的地。若任何最终产物（包括转换文件）仍匹配，阻止发布。

<a name="import-an-existing-private-archive"></a>

### 导入现有私有归档

暂停归档调度，记下目标现有的提交。导入时沿用增量导出的源目录及 `--only`、`--lino`、`--tool-results`、`--min-age` 和 `--known-secrets-file` 设置。如下例。

```bash
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt --apply REVIEW_DIGEST
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./first-increment --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-publish ./first-increment --destination example/session-archive --private --known-secrets-file /path/to/private-literals.txt
```

预览列出匹配的旧元数据与修订标记、跳过原因和与摘要绑定的目标提交。核实旧产物再作为基线。导入将对照不活跃的源验证记录 SHA-256，核实归档文件及其校验和，确认 Links Notation 和附件选项有相应证据。分段的记录要验证连续编号、大小、校验和及已请求的 Links Notation 对应物。所选 Claude 附件也需与源哈希和验证过的产物匹配。预览统计证据缺失或变化、未经验证的产物、附件策略歧义及残留字面值，最多列出 `--limit` 条未验证路径。这些修订仍可按新导出设置和大小限制处理。更改 Links Notation、附件或额外字面值会形成不同修订。以 `--limit` 限制每批，反复预览及应用直至没有合格项。

应用只在现有私有分支的普通 Git 提交中写入修订标记。目标或计划变动时生成新预览。恢复调度前用 `archive-publish --private` 审阅并应用首个增量批次。历史仍然保留，所以归档继续保持私有。回滚时暂停调度，并在现有分支 revert 导入提交。旧 README 留作来源清单的基线。重建总览时，用归档的本地检出并把 Markdown 输出写入另一文件。

```bash
hive-manager archive-overview ./session-archive --legacy-readme ./legacy-archive-readme.md > ./source-overview.md
```

总览保留旧表格列和源链接，并从已发布批次清单加入数量和源大小。每个 Manager 修订计一次，多分片修订亦然。沿用经过取整的旧数据时，大小总数为近似值。后续运行仍使用同一份历史 README 作为基线。

<a name="backup-and-restore"></a>

## 备份与恢复

需要应用一致的快照时先停止实例。执行备份需要能读取状态文件。文件可能由容器用户所有。

```bash
hive-manager deploy --profile ./production.conf backup --output ./hive-state.tar.gz
hive-manager deploy --state-dir ./restored-state restore --input ./hive-state.tar.gz

( umask 077; hive-manager --host hive-production deploy --profile ./hive/production.conf backup --output - > hive-state.tar.gz )
hive-manager --host replacement deploy --state-dir ./restored-state restore < hive-state.tar.gz
```

备份是状态目录的私有归档。要备份的配置请放到目录内，其他文件和 Docker 卷则另存。状态目录包含 Claude、Codex、Agent 技能、Git、GitHub CLI、Hive Mind 会话状态及 start-command 记录和日志。归档可能含凭据。将可信归档恢复到新目录，应用配置前确认 `box` 用户可读。

<a name="reviewed-private-bundles"></a>

### 审阅后的私有备份包

用需审核的备份包选择供应商数据和额外来源。在各命令运行的 Linux 主机安装支持打包的 Manager 和 Python 3.10+。停止部署及其他会写入共享来源的程序。备份经目标 Docker CLI 检查部署并复制选定 Docker 路径。恢复可只依赖 Python 和 GNU coreutils 离线运行。

- `--provider claude` 选择存在的 `claude/` 和 `claude.json`。`--provider codex` 选择 `codex/`。重复参数可两者都选。
- `--state` 选择非供应商托管状态中的 `agents`、`gh`、`git`、`hive`、`start-command` 和 `start-logs`。排除其他顶层项。
- `--path NAME=/absolute/path` 选择状态目录以外的额外主机文件或目录。可用于独立配置或其他已显式审阅的路径。
- `--mount NAME=/container/path` 通过部署容器上的确切目的地选择 Docker 绑定或卷，`NAME=CONTAINER:/container/path` 可选择其他停止容器的挂载。嵌套挂载需单独选。与状态目录重叠的绑定归状态或供应商范围。
- `--legacy NAME=CONTAINER:/absolute/path` 选择停止容器的可写层中标为新增或修改的文件或目录。排除与 Docker 挂载重叠的路径。

计划记录所选路径、源的所有权和权限、容器身份、绑定和范围排除项。捕获数据前会重新解析计划。回执另列跳过的符号链接、特殊文件、嵌套主机挂载和 Docker 归档链接项。计划、备份包和回执均应私有。

```bash
umask 077
set -o noclobber
hive-manager --host hive-production deploy --profile ./hive/production.conf backup --plan \
  --provider claude --mount settings=/run/operator-settings \
  --legacy old-codex=legacy-bot:/home/box/.codex > backup-plan.json
# Review backup-plan.json, then stream the bundle to operator-owned storage.
hive-manager --host hive-production deploy --profile ./hive/production.conf backup \
  --plan-file - --output - < backup-plan.json > hive-private.bundle
hive-manager --host replacement deploy --state-dir ./restored-backup restore \
  --bundle --input - < hive-private.bundle
```

用实际路径代替 `--plan-file -`、`--output -` 或 `--input -` 在目标主机读写。经 SSH 流传输使用标准输入输出，不带 TTY。有名称的包输出以 `0600` 创建，并拒绝覆盖。标准输出的接收侧要设置严格权限，保留文件前检查 SSH 退出状态。

发布新目录前，恢复过程对照清单校验每个文件的 SHA-256 和归档元数据。供应商及公共状态位于 `state/`，额外的具名来源在 `additional/`，私有回执在 `MANIFEST.json`。目录权限是 `0700`，文件是 `0600`，现有属主执行权限保留。默认文件归恢复用户。特权运营者可用 `--owner UID:GID` 把属主改为新部署用户。审阅回执，将恢复后的 `state/` 用作替换配置的状态路径。检查后显式重新挂载额外来源。

备份包可能含凭据、会话记录及配置。目的地、加密、密钥、保留策略和调度由部署方选择。使用访问受控的存储，或流经部署方的认证加密。若需公开会话记录，使用归档命令并审阅脱敏结果。

<a name="telegram-mtproto-proxy"></a>

## Telegram MTProto 代理

代理可独立于机器人运行。`apply` 创建或启动托管经典代理。`deploy --adopt proxy --proxy-name NAME apply` 用 Manager 属主标签重建旧代理。旧容器有经典的 `/data` 绑定挂载时会读取其中的密钥，也可提供私有的 `--secret-file`。提供的密钥必须与挂载及 Manager 已保存的密钥一致。旧容器和配置保留供回滚。

```bash
hive-manager --host hive-production deploy proxy --port 8443 apply
hive-manager --host hive-production deploy proxy --port 8443 verify
hive-manager deploy proxy --port 8443 --public-host proxy.example.net connect
```

`verify` 检查运行状态、所选绑定和容器网络命名空间到各 Telegram 数据中心的 TCP 连通性。应在有权限进入命名空间的 Linux Docker 主机执行。连接失败记为 `unreachable`，命名空间不存在、无权访问或 Docker 端点非本地记为 `unavailable`，两者均使验证失败。`connect` 从调用方检查公共 TCP 可达性。

用 `snapshot` 记录镜像、重启策略、进程、公开端口和密钥 SHA-256。`--check-egress` 及 `--check-mss` 可加入命名空间连通性和 IPv4 TCPMSS 规则。使用 `--secret-file` 时，快照和比较可就地读取 Docker 主机的旧密钥。`compare` 接受目标主机的基线，或用 `-` 经 SSH 从 stdin 读。

```bash
proxy=(hive-manager --host hive-production deploy proxy --port 8443 --proxy-name mtproxy-classic-8443)
observations=(--secret-file /root/.hive-mtproxy-classic-8443/secret --check-egress --check-mss)
"${proxy[@]}" "${observations[@]}" snapshot > proxy.baseline
"${proxy[@]}" "${observations[@]}" compare - < proxy.baseline
```

在受影响的客户端网络上，用预授权的 Telegram StringSession 和私有 API 凭据运行 `proxy-test`。它在收藏消息中往返验证文本，之后删除测试消息。`--media` 加入逐字节文档验证。`--roundtrip-photo` 上传固定的 128 × 128 测试图。`--photo FILE` 支持最多 256 KiB 的自选 JPEG 或 PNG。两种图片方式都比较解码后的尺寸及像素，并容许重新压缩的差异。用 `--direct` 无代理运行相同检查。

```bash
hive-manager proxy-test --credentials ./telegram-api.json --session-file ./telegram.session \
  --proxy-host proxy.example.net --proxy-port 8443 --secret-file ./mtproxy.secret \
  --media --roundtrip-photo
```

<a name="compare-routes-on-the-same-client-network"></a>

### 在同一客户端网络中比较路由

`--matrix routes.json` 依次执行所选现有路由的测试。机密文件（包括可能用到的 FakeTLS 十六进制密钥）按相对矩阵的路径存放。多个候选共用端口时，每次启用一个候选并用 `--route NAME` 测一个矩阵条目。

```json
[
  { "name": "direct", "direct": true },
  { "name": "baseline", "host": "proxy.example.net", "port": 8443, "secretFile": "baseline.secret" },
  { "name": "candidate", "host": "proxy.example.net", "port": 8443, "secretFile": "candidate.secret" }
]
```

先运行客户端基准探测。托管经典代理通过 `proxy update` 启用新镜像或新进程设置并保留旧实例。其他配置如 FakeTLS，使用 `docker create`、`--restart unless-stopped` 和已审阅配置创建停止候选，将同一主机端口映射到 TCP 443。应用前核对两个容器的 ID、镜像和端口绑定。整个过程沿用同一目标、部署名、状态目录、端口及代理名。

```bash
rollout=(hive-manager --host hive-production deploy --adopt proxy --port 8443 --proxy-name mtproxy-classic-8443)
trial=(--candidate staged-faketls)
"${rollout[@]}" "${trial[@]}" trial-plan > trial.plan
cat trial.plan
"${rollout[@]}" "${trial[@]}" trial - < trial.plan
```

候选探测使用相同帐号、客户端网络及媒体选项。保存每个 `proxy-test` JSON 结果。报告使用相同路由名即可计算差值。用 `"${rollout[@]}" rollback` 恢复旧实例。回滚恢复原运行或停止状态，并将暂存候选还原到原名，以便再试。激活中断时也用此命令恢复所记录的旧实例。候选通过实际文本、文档及照片测试后，用 `"${rollout[@]}" accept` 删除保留的旧实例。若后续还要试验，保留本地数据目录和镜像。

<a name="capture-and-compare-tcp-and-application-results"></a>

### 采集并比较 TCP 和应用结果

在同一探测窗口于两个外部接口采集有界经典 pcap。`proxy-pcap` 报告有效负载字节、重传报文及字节、重复 ACK、复位和分方向 ACK 间隙。可比较的流表示同时观察到负载和对端 ACK。接口卸载及抓包丢失会影响测量。用 `--probe` 添加 `proxy-test` JSON，将应用结果与包计数一起记录。`--compare` 比较两份保存报告或两份独立探测结果。

```bash
( umask 077; hive-manager --host hive-production deploy proxy --port 8443 --interface eth0 --seconds 15 --client-ip 192.0.2.12 capture > server.pcap )
hive-manager proxy-pcap --port 8443 --probe candidate-probe.json client.pcap server.pcap > candidate.json
hive-manager proxy-pcap --compare baseline.json candidate.json
```

<a name="stop-or-remove-legacy-proxy-resources"></a>

### 停止或删除旧代理资源

对识别到的非托管容器运行 `proxy inventory`，包括 `mtproxy`、`mtproxy-classic`、`mtproxy-classic-old`、`mtproxy-classic-PORT` 和 `mtproxy-classic-PORT-old`。在有 systemd 和 iptables 访问权限的 Docker 主机上，可加 `--legacy-mss` 检查旧 `mtproxy-mss.service` 及其脚本设置的规则。选择 MSS 钩子会包含完整单元与归属于其配置端口及 MSS 的规则。应用前审核计划中的所有资源。

```bash
cleanup=(hive-manager --host hive-production deploy proxy)
"${cleanup[@]}" --legacy-mss inventory
"${cleanup[@]}" --select mtproxy --select mtproxy-classic-8443-old --legacy-mss cleanup-plan stop > cleanup.json
cat cleanup.json
hive-manager --host hive-production deploy --adopt proxy cleanup - < cleanup.json
```

`cleanup-plan stop` 保留选定容器并停用旧 MSS 钩子，保留钩子文件。`cleanup-plan remove` 删除这些容器和选定的钩子文件。两者都保留镜像、配置和密钥。应用拒绝过期计划，验证 Docker 及 MSS 的结果。部分执行失败后重新生成计划。临时停止后，可启动保留的容器并按需恢复已审核的 MSS 服务。

由 Manager 管理的 IPv4 限制可用 `proxy --port 8443 --mss 1200 mss-unit` 生成 systemd 单元。规则在两个方向按原公开端口匹配 Docker DNAT。

<a name="compose-and-helm"></a>

## Compose 和 Helm

现有 Compose 项目和 Helm 发布可使用相同的 SSH 传输和 Manager 入口。

```bash
hive-manager --host hive-production deploy compose --env-file ./hive/stack.env -f ./hive/compose.yml up -d
hive-manager --host cluster-admin deploy helm list --all-namespaces
```

这些命令使用目标主机的 Docker Compose 文件及 Kubernetes 配置。部署选项见 [Docker 指南](../DOCKER.zh.md) 和 [Helm 安装指南](../../README.zh.md#helm-installation-kubernetes-experimental)。
