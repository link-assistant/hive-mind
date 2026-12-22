# 实验性 X 机器人（概念验证）

`solve`、`hive`、Telegram 和 X 支持 GitHub、GitLab 和 Bitbucket 的直接链接。身份验证、示例及平台差异请参阅 [Git 托管指南](GIT-HOSTING.zh.md)。 在 `X_ALLOWED_REPOS` 中为 GitLab 和 Bitbucket 指定主机名。省略主机名的条目仅适用于 GitHub。

发送 `@BotName solve https://github.com/owner/repo/issues/123` 或 `@BotName solve https://github.com/owner/repo/pull/456`。使用机器人的用户名和一个 HTTPS 链接。机器人从 X 提供的实体中提取对应的展开地址，移除查询参数和片段，仅将地址提交给[调度器](ORCHESTRATOR.zh.md)。其他提及、额外参数、自己的帖子以及同一用户一小时内的重复请求都会被忽略。

## 试用

使用私有 `.env` 文件或等效的 `.lenv` 配置。LINO 中的地址需要加引号，如 `X_USE_ORCHESTRATOR: "worker:8080"`。填写 OAuth 2.0 用户令牌所属账号的数字 ID 和用户名。授予 tweet.read、users.read 和 tweet.write 权限，在到期前更换令牌。应用级令牌无法发帖。

```dotenv
X_BOT_ENABLED=true
X_BOT_ID=123456789
X_BOT_USERNAME=BotName
X_ACCESS_TOKEN=replace-with-user-token
X_ALLOWED_USERS=123,456
X_ALLOWED_REPOS=owner/repo,another-owner/*,gitlab.com/group/project,bitbucket.org/workspace/*
X_USE_ORCHESTRATOR=127.0.0.1:8080
X_POLL_INTERVAL=60
```

**上线前请设置两个白名单。** 留空或省略表示该类别不受限制。用户使用 X 数字 ID，仓库名不区分大小写。公开调用可能消耗额度，并以工作进程的权限执行任务。使用共享的 `HIVE_ORCHESTRATOR_TOKEN` 保护 API，远程连接请使用 HTTPS。

```sh
hive-x-bot --check-config
hive-x-bot --dry-run --poll-interval 60
```

启动后提及机器人。预演仍会读取 X，可能产生读费。匹配结果和成功回复预览会写入日志，状态单独保存，不会提交任务或发帖。停止预演，启动调度器，运行 `hive-x-bot --use-orchestrator 127.0.0.1:8080`。命令行中的地址和轮询间隔优先。

## 与 Telegram 一起部署

把这些变量和 Telegram 配置放入管理器的私有 Docker 环境文件。远程调度器使用 `X_USE_ORCHESTRATOR` 指定地址。在 Telegram 为主进程的本地 DinD 环境中，省略该项可按需启动调度器。保持 `HIVE_ORCHESTRATOR_IDLE_SECONDS` 大于轮询间隔，以便读取最终状态。设置 `HIVE_MIND_MASTER=orchestrator` 时，X 客户端连接主容器的 API 并共用令牌。设置 `X_DRY_RUN=true` 可预演。

```sh
hive-manager deploy --variant dind --env-file ./bots.env --dry-run apply
hive-manager deploy --variant dind --env-file ./bots.env apply
hive-manager deploy logs --follow
```

查看带有 `[x-bot]` 的启动、排队、回复和错误日志。主容器可单独重启 X 进程。自定义启动命令和设置模式会跳过此集成。设置 `X_BOT_ENABLED=false` 并重新部署即可关闭。

## 状态和投递

只读取账号的[提及时间线](https://docs.x.com/x-api/users/get-mentions)，携带 `since_id` 和 `tweet.fields=entities,author_id`。不展开用户信息、不查询个人资料、不跟踪重定向。默认从首次启动时间开始。首次运行前将 `X_SINCE_ID` 设为之前的帖子 ID，可读取该 ID 之后的历史提及。

每个账号运行一个轮询进程。保留 `HIVE_MIND_STATE_DIR` 中的 SQLite 文件（默认路径为管理器挂载的 `~/.hive-mind/state`）。文件保存游标、冷却时间和已接收任务的 ID。调度器使用内存队列，请等任务结束后再重启。无法获取已过期或丢失任务的最终状态。

只有完成、失败或取消才会触发[回复](https://docs.x.com/x-api/posts/create-post)。文本固定且不含链接。提交前记录提及，发帖前移除待回复任务。中断或写入结果不明可能导致提交或回复丢失。为避免重复收费，机器人不会重发。
