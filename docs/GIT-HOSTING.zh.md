# Git 托管

用 HTTPS 链接选择仓库。同一工作进程可以处理 GitHub.com、GitLab.com 和 Bitbucket Cloud 上的项目。系统从经过验证的链接中确定平台，区分不同平台上同名的 `team/repo`。简写 `team/repo` 仍然指向 GitHub。

## 试用直接链接

把示例中的路径和编号换成可访问的项目。试运行可能读取平台数据并克隆仓库。它不会发布改动或启动 AI 智能体。

```sh
solve https://gitlab.com/group/subgroup/project/-/issues/13 --dry-run
solve https://gitlab.com/group/subgroup/project/-/merge_requests/8 --dry-run
solve https://bitbucket.org/workspace/project/pull-requests/8 --dry-run
solve https://bitbucket.org/workspace/project/issues/13 --dry-run
hive https://gitlab.com/group/subgroup/project --all-issues --once --dry-run
hive https://bitbucket.org/workspace/project --all-issues --once --dry-run
```

`solve` 可以处理议题、拉取请求、合并请求或汇集多个议题的仓库任务。GitLab 工作项使用议题流程。`hive` 监控仓库或账号下的开放议题。与 GitHub 一样，议题或拉取请求的列表链接会选中所在仓库。

在 Telegram 中发送 `/solve https://gitlab.com/group/project/-/issues/13` 或 `/merge https://bitbucket.org/workspace/project/pull-requests/8`。工具别名（如 `/codex`）支持同样的链接。`/hive`、`/fix` 和 `/organize` 使用仓库链接。聊天权限仍然生效。

在 X 上发送一条完整的 HTTPS 议题或评审链接，例如 `@BotName solve https://gitlab.com/group/project/-/merge_requests/8`。用 `X_ALLOWED_REPOS=team/repo,gitlab.com/group/project,bitbucket.org/workspace/*` 限制访问。省略主机名的条目仅限 GitHub。通配符只匹配该命名空间的直属仓库。[X 机器人](X-BOT.zh.md)会把规范链接提交给[调度器](ORCHESTRATOR.zh.md)。

## 身份验证

在发送请求的进程中配置凭据。使用调度器时也要配置工作进程。安装 Git、Node.js 和用于 JSON 过滤的 `jq`。通过私有环境变量仅授予流程所需的读写权限。

| 平台            | 首选命令                              | 直接访问 API 的凭据                                                                           |
| --------------- | ------------------------------------- | --------------------------------------------------------------------------------------------- |
| GitHub.com      | `gh`，用 `gh auth login` 登录         | `GH_TOKEN` 或 `GITHUB_TOKEN`                                                                  |
| GitLab.com      | `glab api`，用 `glab auth login` 登录 | `GITLAB_TOKEN`、`GLAB_TOKEN` 或 `GITLAB_ACCESS_TOKEN`                                         |
| Bitbucket Cloud | REST API 2.0                          | Basic 使用 `BITBUCKET_EMAIL` 和 `BITBUCKET_API_TOKEN`，Bearer 仅使用 `BITBUCKET_ACCESS_TOKEN` |

若要在指定的 Bitbucket 工作区创建和查找派生仓库，请将 `BITBUCKET_FORK_WORKSPACE` 设为该工作区的短名称（slug）。工作进程会单独检查源仓库的写入权限，并在本地同步工作区派生仓库的默认分支。在 GitLab 上，`--prefix-fork-name-with-owner-name` 会用连字符连接群组和子群组的名称。在这两项服务上，如果无法确认派生仓库的父仓库，工作进程会停止操作，保留无关的仓库。

找不到命令或命令行不支持选项时，适配器可以使用平台的 HTTP API。请在环境中提供对应的令牌。远程拒绝或写入结果不确定时不会改用另一通道重复写入。Git 的克隆、获取和推送使用仅针对目标主机的临时认证头。各平台 API 地址固定，允许列表不包含自定义服务器。

本地编排器和 Telegram 辅助容器可以同时处理多个平台的任务。编排器只向每个工作进程传递所选平台的令牌变量。Docker 任务按变量名接收这些变量。如果宿主机已通过 `glab` 登录，未安装 `glab` 的镜像也可使用该 GitLab 令牌。

设置 `HIVE_MIND_HOSTING_DEBUG=1` 后，标准错误流将显示主机、请求方法和传输方式。默认关闭，跟踪中不含请求正文和凭据。

### Docker 路由器的托管凭据

在启动器上将 `HIVE_MIND_ROUTER_HOSTING_FILE` 设为私有 JSON 文件的绝对路径。文件应位于代码目录和所有任务挂载点之外。键名必须包含准确的主机和项目路径，包括子组。账户任务需要单独的主机/账户条目。条目缺失或无效时，启动器会在申请令牌前停止。

```json
{
  "gitlab.com/group/subgroup/project": { "GITLAB_TOKEN": "<project-token>" },
  "bitbucket.org/workspace/project": { "BITBUCKET_EMAIL": "bot@example.invalid", "BITBUCKET_API_TOKEN": "<bot-token>" }
}
```

启用 `--use-router` 时，工作进程通过环境变量名接收匹配的托管凭据。Git 和托管 API 直接使用该凭据。路由器只审计模型请求，本地令牌无权访问 GitHub 仓库。使用外部路由器时，请在每个条目中添加单独的 `HIVE_MIND_ROUTER_TOKEN`，仅允许访问模型，禁止访问 GitHub。

文件用于选择凭据，权限和有效期由托管平台控制。请使用短期 GitLab 项目令牌或仅能访问目标项目的专用机器人。Bitbucket 需要检查账户权限时，请使用机器人的 API 令牌和邮箱。请在托管平台配置分支保护并轮换令牌。模型租约结束时托管令牌仍然有效。

## 平台差异

- GitLab 路径可以包含子组。议题和合并请求使用项目内编号，层级操作使用工作项 ID。GitLab 和 Bitbucket 的流水线提供 CI 状态。未知或受阻的合并检查不能算通过。
- GitLab 在原流水线中重试失败或已取消的作业。Bitbucket 会在原提交上启动新流水线并保留拉取请求的目标。为避免重复执行已成功的步骤，在 Bitbucket 上请求仅重试失败的作业会返回错误。取消时使用各平台的原生停止操作。
- GitLab 按标签和议题看板列表筛选任务。`hive --project-mode` 的 `--project-number` 填看板 ID，`--project-owner` 填命名空间，`--project-status` 填列表标签。Bitbucket 分别填写仓库的里程碑 ID、工作区和标签。GitHub 沿用 Projects。
- Bitbucket 的议题流程需要可访问的议题跟踪器。缺少此 API 的工作区仍可直接处理拉取请求。整理工具使用组件和类型，拆分任务在描述中相互引用。
- Bitbucket 没有原生拉取请求标签。标签队列读取登录账号的一条评论，例如 `Hive Mind labels: ["ready"]`。只有该账号的 UUID 能授权标签。相同描述、他人评论或名为 `ready` 的组件都不能授权合并。设置和读取标签须使用同一账号。
- 日志以代码片段形式发布到对应平台。清理后直接上传的上限为 1 MiB。较大的日志沿用附件流程。公开日志中请勿包含私有仓库信息。
- 在 GitLab 和 Bitbucket 上，工作进程在自己发布的评论中记录已修复的子议题链接。如果有人删除该链接，工作进程下次运行时将保留这一改动。

## 实现与测试

入口在 `src/cli`，可复用的命令代码在 `src/lib/cli`，智能体集成在 `src/lib/agents`。旧的顶层命令路径转发到新入口。

从 `src/lib/git-hosting/index.mjs` 导入 `parseUrl`、`getProvider` 和 `getProviderForUrl`。调用前验证解析结果。异步机器人任务使用 `context.mjs` 的 `withTarget`。旧流程通过共享运行器转换 GitHub CLI 参数。适配器仅实现 Hive Mind 使用的操作，不解释任意 Shell 或 GitHub GraphQL 查询。

在源码目录中运行以下只读示例，查看议题或合并请求。`--anonymous` 跳过凭据和 CLI，`--api-only` 使用环境变量中的凭据。省略这两个参数时优先使用 CLI。

```sh
node examples/git-hosting-read.mjs https://gitlab.com/gitlab-org/gitlab/-/work_items/1 --anonymous
```

```sh
node tests/test-git-hosting-providers.mjs
node --test --test-concurrency=1 tests/test-git-hosting-workflows.mjs tests/git-hosting-*.test.mjs
node --test --test-name-pattern='direct link' tests/solve-dry-run-4161.test.mjs
```

测试使用注入的传输层、本地 Git 仓库和命令行测试环境，无需远程仓库写权限。
