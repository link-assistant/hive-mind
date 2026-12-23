# Solve 任务调度

`solve`、`hive`、Telegram 和 X 支持 GitHub、GitLab 和 Bitbucket 的直接链接。身份验证、示例及平台差异请参阅 [Git 托管指南](GIT-HOSTING.zh.md)。

默认情况下，Telegram 机器人使用自己的队列，CLI 在本机执行。在单条 `/solve`、`/codex` 等工具别名、`/merge --auto-resolve`、`/fix` 或 `/hive` 命令中加上 `--use-orchestrator` 即可按需启动本地服务。只有管理员可配置远程地址。

## 启动服务

```sh
orchestrator --api-hostname 127.0.0.1 --api-port 8080 --verbose
```

在另一个终端提交并查看任务。

```sh
solve https://github.com/owner/repo/issues/123 --tool codex --use-orchestrator 127.0.0.1:8080
curl -H 'Accept: text/lino' http://127.0.0.1:8080/api/latest/solve/queue
```

提交成功后会返回任务 ID。提交失败时不会在本机重试。执行节点会去除路由选项，再带上其余参数运行 `solve`。队列与运行中的命令保存在内存中，重启或替换前需等任务完成。长期运行时请使用进程管理器。

服务可使用执行节点的凭据运行命令。仅允许可信人员访问，在客户端和服务端配置相同的私密 `HIVE_ORCHESTRATOR_TOKEN`。绑定非回环地址必须设置令牌。远程部署请使用私有网络和 TLS 代理。客户端支持 HTTPS 地址，勿在地址中包含凭据。健康检查无需认证。

## 选择主进程

- 默认不设置 `HIVE_MIND_MASTER` 或设为 `telegram`。普通命令使用本地队列。无地址的 `--use-orchestrator` 按需启动辅助容器。`/limits` 和 `/queue` 合并显示本地和在线辅助容器的任务，查询不会启动容器。
- 在 Docker 环境文件中设置 `HIVE_MIND_MASTER=orchestrator`，API 将使用 `--use-orchestrator HOST:PORT` 启动 Telegram 辅助容器。机器人将支持的命令全部提交到服务端，仅显示服务端队列，不保存或恢复自己的求解队列。

给[部署管理器](deployment/hive-manager.zh.md)提供含机器人令牌和聊天白名单的私密环境文件。单独的 Telegram LINO 配置使用 `--bot-config FILE`。

```sh
hive-manager deploy --variant dind --env-file ./telegram.env --dry-run apply
hive-manager deploy --variant dind --env-file ./telegram.env apply
```

切换前等待两个队列排空，修改变量后重新执行 `apply`。也可直接用 `orchestrator --telegram-sidecar` 启动容器。显式启动命令优先。两种模式都需要 Docker 守护进程，请使用 DinD 或可信主机的 [Docker 套接字](DOCKER.zh.md)。辅助容器共享主容器的网络命名空间，无需发布端口。Telegram 使用单独的可写挂载 `~/.hive-mind/telegram-sidecar`，配置文件只读。求解服务使用任务镜像和挂载的服务商数据。可通过 `HIVE_ORCHESTRATOR_IMAGE` 指定含两条命令的镜像。

自动服务默认使用回环端口 `8080`（`HIVE_ORCHESTRATOR_PORT`），私密令牌位于 `~/.hive-mind/orchestrator.token`。若连续 `HIVE_ORCHESTRATOR_IDLE_SECONDS` 秒（默认 60）没有等待、执行或监控中的任务，服务退出，Docker 删除容器。手动启动时仅设置 `--idle-seconds N` 才会自动退出。跨主机运行可用 `hive-telegram-bot --use-orchestrator HOST:PORT` 或 `TELEGRAM_USE_ORCHESTRATOR`。

## Hive 调度

```sh
hive https://github.com/owner/repo --once --all-issues --max-issues 10 --use-orchestrator worker:8080
```

CLI 逐项提交选中的任务。在 Telegram 中，API 默认在工作线程内运行 Hive 调度器，独立处理参数、日志和退出状态，保留筛选、排序、依赖、轮询与每个议题的设置。持续监控时即使队列为空也会保持运行。单次执行使用 `--once`。

使用 `/hive --orchestrator-mode` 或 `TELEGRAM_ORCHESTRATOR_MODE` 选择模式。

- `paced`（默认）每次 Hive 运行只允许一个排队中的任务。任务开始后可在并发限制内提交下一个，Hive 会等待退出码。
- `bulk` 尽快提交符合条件的任务。返回结果表示已接收，执行结果需逐项查询。
- `cli` 在服务端启动独立 Hive 进程，按 `paced` 提交。

`/fix` 创建议题，遵循 CI 等待与 `--no-solve` 设置，然后通过同一 API 提交。可用 `/queue` 跟踪任务。

## LINO API 与负载均衡

[LINO REST API](https://github.com/link-foundation/lino-rest-api) 处理序列化、内容协商与错误。默认前缀为 `/api/latest`，也支持 `/api/v0`。

| 方法和路径            | 作用                                                      |
| --------------------- | --------------------------------------------------------- |
| `POST /solve/enqueue` | 提交参数数组 `args` 或 `issueUrl` 与可选的 `tool`、`args` |
| `POST /hive/enqueue`  | 通过 `args` 和可选的 `mode` 启动 Hive                     |
| `POST /fix/enqueue`   | 通过 `args` 启动修复流程                                  |
| `GET /solve/queue`    | 等待中、执行中、已完成和失败的任务、计数与运行中的命令    |
| `GET /solve/limits`   | 为辅助机器人格式化的资源限额和队列计数                    |
| `GET /solve/task/:id` | 保留期内的任务状态与退出码                                |

```sh
curl -H 'Content-Type: text/lino' -H 'Accept: text/lino' \
  --data '(
  issueUrl "https://github.com/owner/repo/issues/123"
  tool "codex"
)' \
  http://127.0.0.1:8080/api/v0/solve/enqueue
```

`GET /health` 无版本前缀。启用认证后请求需附带 `Authorization: Bearer TOKEN`。

```sh
orchestrator --upstream first:8080 --upstream second:8080
```

每次提交都会选择等待与执行任务总数最少的可用节点。上游共用另一令牌时设置 `HIVE_ORCHESTRATOR_UPSTREAM_TOKEN`。避免循环配置。不可达节点会跳过，全部不可用时返回 HTTP 503。提交结果不确定时不会自动重试，请先检查队列。执行节点复用机器人的分工具队列、资源检查与服务商限额。
