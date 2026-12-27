# 路由器隔离（`--use-router`） (languages: [en](ROUTER.md) • zh • [hi](ROUTER.hi.md) • [ru](ROUTER.ru.md))

> **⚠️ 实验性功能。** 该选项可用，sidecar 也能正常工作，尚未覆盖的部分列在[尚未覆盖的范围](#尚未覆盖的范围)一节中——每次启用路由器的运行也都会自行打印这些内容。在依赖它做隔离之前请先阅读该节。

对于 GitLab 和 Bitbucket，`--use-router` 将模型请求交给路由器，AI 订阅凭据保留在辅助容器中。Git 和 API 使用专用凭据直接访问托管平台。请在 Docker 启动器上配置[托管凭据](GIT-HOSTING.zh.md)。下文的 GitHub 拦截和代理策略仅适用于 GitHub 任务。

默认情况下，Docker 隔离的任务会直接拿到操作者本人的订阅：凭据（`~/.claude/.credentials.json`，对 Codex 而言则是 `~/.codex/auth.json` 所链接的共享目录 `~/.codex/.hive-mind-auth`）、会话目录（`~/.claude/projects`、`~/.claude/sessions`，以及 Codex 的 `sessions`、`archived_sessions`、`thread-writer-locks` 和 `rollout-migrations` 及其独立的 SQLite 与审计目录）和 `~/.config/gh` 会被绑定挂载进容器（应用目录的其余部分自 [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190) 起保持每个容器独立）。容器内的智能体因此持有原始的厂商 OAuth 凭据，可以无限制地消耗订阅，除了它自己愿意写下的内容之外不留任何记录。

`--use-router` 会撤销这些挂载。凭据只留在唯一的 `hive-mind-router` sidecar 容器中，每个任务获得自己的短期令牌，每一次模型请求都会落入属于该令牌的日志。

```bash
solve https://github.com/owner/repo/issues/42 --isolation docker --use-router
```

## 有何变化

|                    | 默认                | 使用 `--use-router`                                       |
| ------------------ | ------------------- | --------------------------------------------------------- |
| 厂商凭据           | 绑定挂载进任务      | 仅挂载进 sidecar                                          |
| 任务的模型端点     | api.anthropic.com   | `https://link-assistant-router`                           |
| 任务的 GitHub 端点 | 直连 api.github.com | api.github.com，在容器内被解析到路由器                    |
| 任务的 git remote  | github.com          | `https://link-assistant-router/git/<owner>/<repo>`        |
| 任务持有的凭据     | 订阅本身            | 仅限该任务的 `la_sk_…` 令牌                               |
| 令牌有效期         | —                   | 任务容器一退出即吊销；24 小时 / 5000 次请求的上限只是兜底 |
| 请求日志           | 无                  | 每个令牌一份脱敏 JSONL 日志，吊销后仍保留                 |
| 网络               | 任务自身的网络      | 任务另外接入内部网络 `hive-mind-router`                   |

不加该选项则一切照旧。默认路径保持不变是有意为之：这是可选启用的隔离，而不是一次迁移。

## 工作原理

1. **Sidecar。** 第一个使用路由器的任务会在 `--internal` Docker 网络上启动 `ghcr.io/link-assistant/router:0.125.4`——版本是固定的，因此上游发新版不会在本仓库没有提交的情况下改变任务所对话的对象——容器名为 `hive-mind-router`，宿主机上的任何进程都无法访问该网络。它只监听自己在该网络上持有的那个地址：入口脚本解析自身的 `link-assistant-router` 别名并作为 `--host` 传入，拒绝在 `0.0.0.0` 上启动；随后才接入用于上游访问的网络（`bridge`，或 `HIVE_MIND_ROUTER_UPSTREAM_NETWORK`），因此监听套接字永远不会覆盖其他容器或宿主机能触及的地址（[router#545](https://github.com/link-assistant/router/issues/545) 请求将其作为原生选项）。旧版本遗留、直接建在 bridge 上的 sidecar，会在没有任务再持有它时被替换。它自己在 443 端口终结 TLS，使用的自签名证书同时覆盖 `link-assistant-router` 和 `api.github.com` 两个名字。操作者的 `~/.claude`、`~/.gemini` 和 `~/.qwen` 挂载进去，并由 `CLAUDE_CODE_HOME`、`GEMINI_HOME` 和 `QWEN_HOME` 指向。`CODEX_HOME` 指向共享的 `~/.codex/.hive-mind-auth` 目录；当 `HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH=0` 指定 API 密钥提供方时，不挂载该目录。无论哪个工具启动 sidecar，操作者的 Codex SQLite、审计和会话目录都会挂载到任务路径，因为在任务持有租约期间，运行中的 sidecar 只会被验证而不会被重建（[issue #4248](./case-studies/issue-4248/README.md)）。这是订阅唯一存在的地方（R3）。
2. **令牌。** Hive Mind 通过 `router tokens issue` 为每个任务签发一个令牌，以会话 id 标注，并用 `--github-repo` 将其限定在该任务所要处理的那一个仓库上。令牌绝不在任务之间共享——正是这一点让每个任务的日志只属于它自己（R6）。
3. **任务。** 任务容器在自身网络之外再接入路由器网络，并获得指向 sidecar 的 `ANTHROPIC_BASE_URL`（OpenAI 兼容工具则是一条生成的 provider 记录）以及令牌。Claude Code 的*每一次*请求都经由 `ANTHROPIC_BASE_URL` 发出，包括智能体的子循环，因此没有任何路径能悄悄绕开代理。
4. **信任与拦截。** 在启动闸门仍扣住任务命令的这段时间里，Hive Mind 会把路由器的 CA 写进容器，在 `/etc/hosts` 中把 `api.github.com` 指向路由器，并把 git 配置成经由 `https://link-assistant-router/git/…` 推送。每个客户端都按它自己期待的方式被告知该 CA：Node 用 `NODE_EXTRA_CA_CERTS`，`gh` 和 Rust 客户端用 `SSL_CERT_FILE`——后者会*替换*系统信任库，因此交给它们的是公共根证书加上路由器 CA 的合集——curl 用 `CURL_CA_BUNDLE`，git 用 `http.<url>.sslCAInfo`。因此未经改动的 `gh` 会在毫不知情的情况下访问到路由器，而任务本身不持有任何 GitHub 令牌（R12）。
5. **Formal AI。** 使用 `--model formal-ai` 的运行有两个 sidecar。路由器加入 Formal AI 网络，并把该 sidecar 存为一个 provider（`router providers add`），因此该模型是*经由*路由器提供的，也像其他模型一样被记录（R11）。注册它不会改道其他任务：路由器按请求中的模型 id 分派。
6. **租约。** sidecar 以租约计数，而非布尔开关。只要还有任务持有租约它就运行，最后一个释放时才停止（R5）。停止操作绝不触碰数据卷。
7. **任务结束。** 租约被释放时，任务的 `~/.claude` 和 `~/.claude.json` 会先被复制进路由器数据卷的 `task-sessions/<sessionId>/`，然后才吊销令牌（R7）。Codex 实时写入 rollout 和审计输出。任务结束后父进程会[合并 SQLite 副本](CODEX-SQLITE.md)（[issue #4248](./case-studies/issue-4248/README.md)）。`docker cp` 对已停止的容器同样有效，因此崩溃或被杀死的任务与正常退出的任务一样能被完整导出。

被杀死的机器人或重启的宿主机都无法让 sidecar 永远运行下去：Telegram 机器人每五分钟将租约与 Docker 核对一次，并停止没有任何存活任务在用的 sidecar。不足一小时的租约一律保留，因此仍在启动中的任务不会被釜底抽薪。

## 审计轨迹

整套安排的意义在于：事后你能回答"这个智能体到底做了什么？"。

- `requests/<token-hash>/requests.jsonl` —— 该令牌发出的每一次请求，已脱敏。
- `audit.jsonl` —— 每个获授权的请求一行：时间、令牌 id、签发该令牌时的会话标签、provider、接口、路径与模型。
- `task-sessions/<sessionId>/` —— 智能体自己的会话记录，在容器被回收前从中导出。

这些内容位于命名卷 `hive-mind-router-data` 中，**Hive Mind 的任何代码路径都不会删除它**。它比 sidecar 活得更久；停止或重建路由器都不会影响它。如何把它读回来——包括在没有路由器运行时——见[收集日志](./COLLECTING-LOGS.zh.md)：

```bash
node examples/collect-logs.mjs --out ./audit
```

## 配置

| 变量                                      | 含义                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `HIVE_MIND_USE_ROUTER=1`                  | 等同于传入 `--use-router`；机器人和嵌套的 `solve` 运行以此继承该决定                        |
| `HIVE_MIND_ROUTER_URL`                    | 使用已在运行的路由器而不启动 sidecar。必须是纯粹的 `http(s)://host[:port]` 源               |
| `HIVE_MIND_ROUTER_TOKEN`                  | 该外部路由器的令牌。设置了 `HIVE_MIND_ROUTER_URL` 时必填                                    |
| `HIVE_MIND_ROUTER_SIDECAR=0`              | 永不启动或停止 sidecar（适用于自行管理路由器的操作者）                                      |
| `HIVE_MIND_ROUTER_IMAGE`                  | 覆盖路由器镜像                                                                              |
| `HIVE_MIND_ROUTER_ROUTES`                 | 当镜像标签无法判断版本时（摘要或 `latest`），强制指定路由方言：`legacy` 或 `canonical`      |
| `HIVE_MIND_ROUTER_EXTRA_ARGS`             | 仅支持 sidecar 资源限制；允许的参数与持久卷检查参见[英文配置说明](ROUTER.md#configuration)  |
| `CODEX_CLIENT_VERSION`                    | 路由器向 ChatGPT 后端声明的 Codex 客户端版本；未设置时使用它自带的较新默认值                |
| `HIVE_MIND_ROUTER_TOKEN_SECRET`           | 自行提供令牌签名密钥，而不是生成一个                                                        |
| `HIVE_MIND_ROUTER_GH_HOST`                | 经由该 HTTPS 主机访问 GitHub，而不拦截 `api.github.com`（外部路由器需要）                   |
| `HIVE_MIND_ROUTER_GITHUB=0`               | 完全不路由 GitHub 流量；任务保留自己的 `gh` 凭据                                            |
| `HIVE_MIND_ROUTER_DRAIN_SESSIONS=0`       | 任务结束时不归档会话数据                                                                    |
| `HIVE_MIND_SESSION_ARCHIVE_DIR`           | 将会话数据归档到该宿主机目录而非路由器数据卷                                                |
| `HIVE_MIND_GIT_HOOKS_DIR`                 | 存放生成的 `pre-push` 守卫的宿主机目录（默认 `~/.hive-mind/git-hooks`）                     |
| `HIVE_MIND_ALLOW_DESTRUCTIVE_PUSH=1`      | 仍然允许启用路由器的任务强制推送或删除远端 ref                                              |
| `HIVE_MIND_ROUTER_UPSTREAM_NETWORK`       | 已完成绑定的 sidecar 之后为访问上游而接入的网络（默认 `bridge`；`--internal` 网络会被拒绝） |
| `HIVE_MIND_ROUTER_AUTH_GUARD_INTERVAL_MS` | 守卫重新读取凭据文件的间隔，单位毫秒（默认 `1000`，范围 `100`–`1000`）                      |

### 签名密钥

用于签发令牌的密钥只生成一次，以 `0600` 权限存放在机器人状态目录中。持有它的人就能针对订阅签发令牌，因此：

- 它绝不会进入任务的环境变量；
- 它绝不会被写入日志；
- `examples/collect-logs.mjs` 有意拒绝把状态目录复制进证据归档，只报告其路径。

如果你通过 `HIVE_MIND_ROUTER_TOKEN_SECRET` 自行提供密钥，请按根凭据对待它。

## 路由器版本与路由方言

路由器 `1.0.0` 替换了全部公开路由并删除了旧路由，因此两代之间**没有**任何共同路径。把 `0.119.0` 和 `1.2.0` 并排探测（[`experiments/issue-2202/compare-router-routes.sh`](../experiments/issue-2202/compare-router-routes.sh)）得到的是互不相交的两列——在一边有响应的路径，在另一边都是 `404`：

| 用途               | `legacy`（路由器 `< 1.0`） | `canonical`（路由器 `>= 1.0`）     |
| ------------------ | -------------------------- | ---------------------------------- |
| 健康检查           | `/health`                  | `/api/health`                      |
| Claude / Anthropic | `/`（根）                  | `/api/services/anthropic`          |
| Codex、OpenAI      | `/v1`                      | `/api/services/codex/v1`           |
| GitHub REST        | `/api/v3`                  | `/api/services/github/api/v3`      |
| GitHub GraphQL     | `/api/graphql`             | `/api/services/github/api/graphql` |
| git 传输           | `/git/`                    | `/api/services/github/git/`        |
| 令牌管理           | —                          | `/api/management/tokens`           |

Hive Mind 两种方言都会说，并根据 `HIVE_MIND_ROUTER_IMAGE` 的标签选择：主版本 `0` 用 `legacy`，`1` 及以上用 `canonical`。不带版本的标签——摘要或 `latest`——按 `canonical` 处理；若要另行指定，请设置 `HIVE_MIND_ROUTER_ROUTES`。其余都无需改动：健康探测、各工具的基础 URL、Codex 的 `config.toml`、git 的 `insteadOf` 前缀以及模型目录端点全部由方言推导得出。

**默认固定版本为 `0.125.4`——`0.x` 系列中最高的一个发布——而固定版本保持在 `1.0` 以下是一个有意的取舍。** 在 `canonical` 下 GitHub 代理只挂载在 `/api/services/github/…`，而 `gh` 会把自定义主机的 REST 基地址构造成 `https://<host>/api/v3/`，且没有任何路径前缀设置——因此在 `1.x` 路由器上，任务发出的 `gh api` 与 GraphQL 调用**不会**经过中介。`git` 不受影响，因为 `url.<prefix>.insteadOf` 接受任意前缀。移动默认固定版本会删除本页所记载的一项能力，因此它要等 [router#415](https://github.com/link-assistant/router/issues/415)。如果你需要新的接口面，把 `HIVE_MIND_ROUTER_IMAGE` 指向 `1.x` 镜像即可；运行开始前会打印 `gh` 这一缺口。

在 `0.x` 之内，固定版本停在系列顶端另有原因：**低于 `0.120.0` 时，使用 Codex 的任务会被告知它最新的模型不存在。** ChatGPT 后端把这些模型挡在一个客户端 `version` 请求头之后，而路由器从 `0.120.0` 起才开始发送该头；没有它，`POST /responses` 会返回 `Model not found`。`0.119.0` 与 `0.125.4` 已并排探测：全部 17 条路由的响应一致，按任务签发与吊销令牌的行为一致，读取挂载订阅的方式也一致——因此这次上移没有代价，却补上了那个缺口（[`docs/case-studies/issue-2202/data/measurements/router-pin-0.125.4-2026-09-04.md`](./case-studies/issue-2202/data/measurements/router-pin-0.125.4-2026-09-04.md)）。它同时带来了 `SIGTERM` 处理，因此对 sidecar 执行 `docker stop` 不再要等满宽限期才被 `SIGKILL`。

两种方言下凭据接线方式相同：挂载 `~/.claude`、`~/.gemini`、`~/.qwen` 以及 Codex 的共享目录 `~/.codex/.hive-mind-auth` 并配上对应的 `*_HOME` 变量，仍然是路由器获取订阅的方式，并**不需要** `router auth import`——不带参数的导入读取的是厂商自己的家目录而非路由器的，因此它找不到可采纳的东西。测量记录见 [`docs/case-studies/issue-2202/data/measurements/router-credentials-and-tokens-2026-09-04.md`](./case-studies/issue-2202/data/measurements/router-credentials-and-tokens-2026-09-04.md)。

## 破坏性 git 操作

issue 中的 R13 要求让智能体在物理上失去销毁数据的能力。三层共同覆盖它；三层合起来之后，只剩下带 `--no-verify` 的强制推送还能抵达远端。

| 层级                                               | 覆盖范围                                                                                              | 如何被绕过                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 远端的[分支保护](./BRANCH_PROTECTION_POLICY.zh.md) | 对受保护分支的强制推送与删除                                                                          | 在任务内部无法绕过                        |
| 每个启用路由器的任务中的 `pre-push` 钩子           | 删除任何远端 ref，以及任何会丢弃远端已有提交的推送——也就是 `git reset --hard` + `push --force` 的形态 | `git push --no-verify`                    |
| 经路由器中转的 git 传输                            | ref **删除**与**非快进**更新，由路由器自己以 HTTP 403 拒绝——在任务内部无法绕过                        | 操作者在路由器上为具名 ref 设置的放行规则 |

钩子在宿主机的 `~/.hive-mind/git-hooks`（`HIVE_MIND_GIT_HOOKS_DIR`）中生成，并以**只读**方式挂载进任务，因此任务无法修改约束自己的那条规则。`GIT_CONFIG_COUNT` 和 `GIT_CONFIG_KEY_0=core.hooksPath` 会将钩子应用于任务，同时保留操作者的全局 Git 配置。

普通推送、新分支和新标签都不受影响，而且该守卫只存在于启用路由器的任务中。`--allow-fork-divergence-resolution-using-force-push-with-lease` 会把操作者已经给出的强制推送授权带进容器；`HIVE_MIND_ALLOW_DESTRUCTIVE_PUSH=1` 则是手动做同一件事。

第三层已经就位：启用路由器的任务经由 `https://link-assistant-router/git/<owner>/<repo>` 推送，自身不持有任何 GitHub 凭据，`git push origin :branch` 会从路由器得到 `HTTP 403`。自路由器 `0.110.0` 起，强制推送同样会被拒绝：路由器会询问 GitHub 的 compare API，判断待推送的提交是否领先于当前提交，只有领先时才转发 packfile；当它得不到可信的答复时则直接拒绝（[router#272](https://github.com/link-assistant/router/issues/272)，已在 [router#273](https://github.com/link-assistant/router/pull/273) 中修复）。本仓库固定为 `0.125.4`，因此这一层是生效的。

上述测量是在修复之前针对 `0.109.0` 做的，此后固定版本已两次变更而探针未重跑——如果你需要当前的结果而非记录中的结果，见 `experiments/issue-2164/probe-git-transport.sh`。

第二层是减速带，不是牢笼：读过本页的智能体可以绕过它。它消除的是意外，而非对手。第一层和第三层才是任务无法绕开的——但要注意下一节的说明：第一层本身可以通过 GitHub API 触及。

## 唯一的凭据，而且只能是路由器的（issue #2190）

启用路由器的任务只有一份凭据：路由器为它签发的 `la_sk_…` 令牌。两套机制保证这一点不变。

- **退出即吊销。** Hive Mind 在后台对任务容器执行 `docker wait`，容器一停止就立刻吊销令牌，无论原因是正常结束、崩溃、`docker kill` 还是宿主机杀掉了进程。令牌上 24 小时 / 5000 次请求的上限，只是为 `solve` 进程自身在来得及吊销之前就死掉的情形兜底。
- **凭据守卫。** CLI 运行期间，Hive Mind 每秒重新读取容器内的凭据面：`~/.claude/.credentials.json`、`~/.claude.json`、`~/.claude/settings.json` 与 `settings.local.json`、`~/.codex/auth.json` 与 `config.toml`、仓库自己的 `.codex/config.toml`、`gh` 的 `hosts.yml`、`~/.git-credentials` 和 `.netrc`。Claude 和 Codex 在创建原生命令前检查这些文件，包括恢复会话和连接验证。只要其中任何一个变成了不是路由器令牌的凭据——OAuth 登录、API 密钥、指向路由器以外任何地方的 `model_provider` 或 `base_url`——任务就会立即以退出码 **77** 终止，并打印指明文件的 `Security violation (issue #2190)` 信息。这被视为安全违规而非可恢复的错误：换掉凭据的任务，是在用路由器从未见过也从未记录的东西同厂商对话。选择路由器后必须提供任务令牌，且守卫始终启用，不受 `HIVE_MIND_ROUTER_AUTH_GUARD` 影响。无法读取的凭据路径、格式错误的设置以及无效的提供商 TOML 均会被拒绝。文件必须是非符号链接的普通文件，且不超过 1 MiB；Codex 检查支持带引号的 TOML 键和点分键。

使用路由器的 Codex 命令不会加载 shell 登录配置，防止其替换已检查的环境。文件守卫在启动时检查列出的文件，并轮询持久变更。它尚未建立六种工具的完整凭据权威，也不覆盖仅保存在内存中的凭据。

准入检查还会根据已声明的 Router 任务令牌、源地址和路由方言确定原生 API 凭据及端点。缺失或更改的值会被拒绝，且不会输出其内容。任务环境会将所选方言传递给嵌套启动。这些检查无法控制原生 CLI 内存中已经持有的凭据。

Agent、OpenCode、Gemini 和 Qwen 也会在新建命令、恢复会话和连接探测之前检查最终启动环境。读取输出时，它们监控上述共享凭据文件；即使流或输出处理出错，也会保留安全拒绝结果，不进行普通重试。通过路由器启动的 Qwen 不加载 shell 登录配置。共享连接分发和 Hive 启动会将显式 Router 选择传递到准入检查，包括 Formal AI 可用性检查；启动拒绝保留退出码 77。其他工具专用凭据存储、原生 CLI 内存中的凭据控制，以及持久化 Router 审计仍未完成。

Agent、OpenCode、Gemini 和 Qwen 在创建命令后立即启用上述文件监控，早于输入连接或日志记录。即使文件在错误处理前消失，已发现的违规仍会导致安全拒绝。放弃的命令会在监控关闭前被取消，包括在读取输出前日志记录失败的情况。这些检查涵盖有界的进程组清理，但尚未实现完整的原生请求管控。

Claude 和 Codex 同样在连接输入或记录命令日志前启用可保留违规决定的监控。显式 Router 选择会传入实际原生进程环境。失败的执行会在普通重试前取消命令；Claude 还会停止实时输入轮询和本次执行的计时器。有界的 Claude 进程组及轮询测试覆盖日志失败，但原生请求权限和完整 Router 生命周期仍未完成。

文件检查还会拒绝常规或选定 XDG 数据目录中的 Agent/OpenCode `auth.json`，以及常规或选定原生配置或认证目录中的 Gemini/Qwen `oauth_creds.json`。相对路径以原生命令工作目录为基准解析，并展开 Qwen 的 `~`。OpenCode 的内联 `OPENCODE_AUTH_CONTENT` 凭据注册表也会被拒绝。现有有界文件读取和持续轮询覆盖这些存储；提供商配置、其他环境变量选择器及原生内存凭据仍需要完整请求管控。

OpenCode 的连接检查和任务运行使用生成的 OpenAI 兼容提供商。请选择 Router 目录中公布的准确模型 ID。提供商会将该 ID 和任务令牌发送到选定的 Router 端点。通过 Router 运行的任务容器使用独立的 OpenCode 数据，准入检查会拒绝显式设置的 `OPENCODE_DB`。

Router 监控诊断采用尽力记录方式：日志函数抛错或 Promise 拒绝不会关闭监控或产生未处理的拒绝。停止处理器的同步或异步失败会保留原始违规决定，且不会再次调用停止操作。安全拒绝会被保留；实际取消是否成功仍取决于原生停止操作。

六种工具也会监控正在运行的版本检查和连接验证命令。每个探测进程都会收到已检查的原生环境，包括显式 Router 选择以及 Agent/Codex 的环境覆盖项。检测到违规后会停止探测；即使文件随后消失，也会保留安全拒绝，阻止普通版本回退、Claude 管道回退或重试。未启用 Router 的验证保留原生凭据存储。

## 尚未覆盖的范围

每次启用路由器的运行都会在开始前打印这些内容。它们是实验阶段如实的边界：

- **对 GitHub API 的破坏性调用是按方法拦截的，而不是按后果**（[router#329](https://github.com/link-assistant/router/issues/329)）。路由器会拒绝所有 `DELETE`、REST 的强制 ref 更新以及破坏性的 GraphQL mutation，但不会拒绝换一种写法达成的同样后果：`PUT /repos/{o}/{r}/branches/{b}/protection` 会整体替换保护对象，`PUT .../rulesets/{id}` 可放宽 ruleset，`POST .../transfer` 会转移仓库，`PATCH /repos/{o}/{r}` 则能改动 `visibility`、`archived` 或 `default_branch`。分支保护可经由此路径触及，因此应把它视为稳妥的默认设置，而不是任务碰不到的控制手段；凡是不允许被改动的东西，都应放在该令牌 `--github-repo` 范围之外。实际影响的边界，取决于路由器向上游出示的那个 `gh` 凭据的权限。
- **Formal AI sidecar 自身的上游调用不经过路由器。** `--model formal-ai` 会经由路由器抵达 Formal AI，但如果该服务器本身去调用厂商 API，那一段会直接从 sidecar 出去。
- **非 Claude 工具的验证较少。** codex、gemini 和 qwen 通过路由器的 OpenAI 兼容接口和一条生成的 provider 记录接入；只有 Claude Code 在 `experiments/issue-2164/` 中有端到端的证据。
- **不接受模型别名。** 路由器按设计不内置别名表（[router#192](https://github.com/link-assistant/router/issues/192)），并且在这一点被提出时明确不打算加入层级解析（[router#323](https://github.com/link-assistant/router/issues/323)），因此 `--model sonnet` 会失败，而 `--model claude-sonnet-4-5-20250929` 可用。自 `0.115.0` 起，拒绝信息会列出该部署确实宣告的 id，因此写错名字时也能看到正确的那个。这影响的是整个以层级命名的接口——`--plan`、`--escalate` 以及内置的回退链都使用层级名——所以在启用路由器的运行中请固定使用带日期的 id。
- **`1.x` 路由器无法中介 `gh`。** 它的 GitHub 代理位于 `/api/services/github/api/v3`，而 `gh` 没有路径前缀设置，因此 `gh api` 与 GraphQL 会绕过中介直接离开任务，而 `git` 仍然经过路由。只有通过 `HIVE_MIND_ROUTER_IMAGE` 主动选用才会遇到；默认固定版本没有这个缺口（[router#415](https://github.com/link-assistant/router/issues/415)）。
- **`HIVE_MIND_ROUTER_GITHUB=0` 会关闭 GitHub 路由**；而外部路由器（`HIVE_MIND_ROUTER_URL`）没有我们的容器网络可供拦截，因此需要 `HIVE_MIND_ROUTER_GH_HOST`。这两种情况下任务都保留自己的 `gh` 凭据，其 GitHub 调用不受中介。

## 前置条件

- `--isolation docker`。没有要隔离的容器，路由器隔离便无从谈起。
- Docker 能够拉取 `ghcr.io/link-assistant/router:0.125.4`（可用 `HIVE_MIND_ROUTER_IMAGE` 覆盖）。下限是 `0.110.0`：更早的版本会放行强制推送，而低于 `0.120.0` 则无法使用新的 Codex 模型。`1.x` 镜像同样可用，但有上文所述的 `gh` 注意事项。
- 路由器镜像必须包含 `sh`、`getent` 和 `awk`：sidecar 的入口脚本靠它们只绑定内部网络地址。固定版本的镜像满足这一点。
- 如果无法连上路由器，任务**不会启动**。退回直接使用凭据会悄悄取消掉该选项本要提供的隔离。

## 另见

- [收集日志](./COLLECTING-LOGS.zh.md) —— 系统中所有日志位置及其收集方法
- [Docker 支持](./DOCKER.zh.md) —— 路由器所依托的隔离机制
- [分支保护策略](./BRANCH_PROTECTION_POLICY.zh.md) —— 针对破坏性 git 操作的控制手段
- [案例研究：issue #2164](./case-studies/issue-2164/README.md) —— 该设计背后逐条需求的分析
- [案例研究：issue #2202](./case-studies/issue-2202/README.md) —— 路由方言的测量结果，以及固定版本背后的推理
- [案例研究：issue #2190](./case-studies/issue-2190/README.md) —— sidecar 为何只绑定一个地址、退出即吊销并守卫凭据文件
