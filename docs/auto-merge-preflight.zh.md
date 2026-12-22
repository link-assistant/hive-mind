# 自动合并预检与未完成的会话

在开始监控拉取请求之前，solve 会检查指定的目标分支、是否处于分叉模式以及仓库权限。如果确认只有读取权限，就需要维护者合并。如果 GitHub 返回的权限数据为空、格式有误或查询失败，solve 会报告无法验证权限。

只读 GitHub 命令遇到临时网络故障（包括 Go HTTP 的 EOF）时，会按现有退避策略重试。相关设置为 `HIVE_MIND_MAX_GITHUB_TRANSIENT_RETRIES` 和 `HIVE_MIND_INITIAL_GITHUB_TRANSIENT_DELAY_MS`。使用 `--verbose` 可查看命令、尝试次数、GitHub 错误和监控状态。如果发布评论后响应丢失，就无法确认评论是否已送达。手动重试前请先查看拉取请求。

使用 `--auto-merge` 时，若关联议题因已完成或重复而关闭，其他检查通过后仍可合并。可分别使用 `--no-auto-merge-completed-issues` 或 `--no-auto-merge-duplicate-issues` 阻止合并。若议题因不在计划内而关闭，需设置 `--auto-merge-not-planned-issues` 才允许合并。关闭原因缺失或未知时始终暂停合并。这些选项本身不会启用自动合并。

若 PR 已就绪且唯一的阻塞原因是议题已关闭，solve 会保留 PR 和分支，发布后续操作说明，记录 `held`（`issue_closed`）并以退出码 0 结束。存在其他阻塞原因或发布通知失败时，退出码仍为 1。即使随后合并成功，只要仍无法验证结果，会话也会标记为未完成。最后一条进度事件会记录自动合并停止的原因、阻塞通知是否发布失败以及验证是否有明确结论。Telegram 从会话日志读取该事件。只有监控循环正在运行时，日志页脚才会显示监控仍在继续。

运行 `node tests/issue-4317-auto-merge-eof.test.mjs` 可离线复现问题。测试使用模拟的 GitHub CLI 重现拉取请求 #154 中的用户查询失败、权限不可用及评论响应丢失，并验证恢复过程。

## 来自外部分叉仓库的拉取请求

通过网址或 `--auto-continue` 继续处理拉取请求时，solve 会在准备工作区前检查分叉仓库是否允许上游维护者编辑。每次启动、重启或恢复会话前都会重新检查。分叉仓库所有者本人运行命令时，以及处理同一仓库内的分支时，无需此授权。旧的维护者推送选项仍然可用。`--auto-fork` 和 `--auto-merge` 均无法跳过检查。

如果编辑权限已关闭或无法确认，solve 会以非零状态码退出。请在拉取请求中查看发给双方维护者的通知。如果无法访问 GitHub，请先恢复访问。分叉仓库所有者可启用维护者编辑权限并重新运行 solve。启用前请阅读 [GitHub 关于工作流和机密访问权限的警告](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/allowing-changes-to-a-pull-request-branch-created-from-a-fork)。作者也可以自行推送修复，维护者可以关闭拉取请求或另建一个来替代它。如果外部分叉允许编辑，用户提示会要求求解器检查所有更改是否存在安全威胁，并修复可疑行为。

### 紧急合并

`solve https://github.com/OWNER/REPO/pull/NUMBER --unsafe-forced-auto-merge` 会尝试立即以管理员权限合并，无需启动工作会话。它会跳过求解器的审查、安全检查、问题完成情况检查和 CI 检查。这可能导致恶意更改上线或发布失败。请先独立审查更改。只有在愿意承担这些风险，并能在合并后立即修复 CI/CD 故障或回退时，才应使用此选项。

此选项默认关闭，必须明确指定拉取请求。它使用带有 `--admin --merge --match-head-commit` 的 [gh pr merge](https://cli.github.com/manual/gh_pr_merge)，检查显式指定的 `--base-branch`，并在操作后验证合并状态。冲突、草稿状态、仓库规则或权限不足仍可能导致 GitHub 拒绝合并。失败时命令直接结束，不会启动求解器。试运行和仅准备命令时均不会尝试合并。
