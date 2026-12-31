# Formal AI 草稿 (languages: [en](FORMAL-AI-DRAFTS.md) • zh • [hi](FORMAL-AI-DRAFTS.hi.md) • [ru](FORMAL-AI-DRAFTS.ru.md))

本仓库中新开且符合条件的 issue 会在几分钟内获得 Formal AI 的一次尝试，落在一条无人依赖的分支上。尝试错了不花什么代价；尝试对了就省下了第一个提交。失败的尝试同样不是浪费：它在公开处失败，并附着自己的会话证据，而这次失败正是下一次改进元算法所用的输入。

这是对 [issue #2233](https://github.com/link-assistant/hive-mind/issues/2233) 的回应。

## 运行的是什么

`.github/workflows/formal-ai-draft.yml` 由 `issues: opened` 触发——而不是由人工挑选的标签触发，因为要的是每天的证据数量，而不是由人来判定哪些 issue 值得一试。它在已发布的 `konard/hive-mind:<version>` 镜像中运行一条命令，其中 `<version>` 是所检出工作流的 `package.json` 版本：

```bash
solve <issue-url> \
  --tool agent \
  --model formal-ai \
  --attach-logs \
  --development-log \
  --verbose \
  --attribution formal-ai \
  --no-auto-continue \
  --no-auto-restart-until-mergeable \
  --no-auto-restart-on-uncommitted-changes \
  --log-dir /home/box/logs
```

拉取镜像后，如果已有开放的 PR 使用 `issue-<number>-*` 分支，工作流会以 `issue-has-open-pull-request` 跳过尝试。如果在检查后才出现 PR，`--no-auto-continue` 会让草稿会话使用自己的分支。工作流会先验证 `solve` 报告创建的 PR，再添加 `formal-ai-draft` 标签、恢复草稿状态或触发检查。

这正是 Hive Mind 自己的路径，因此这些草稿是一项持续且无法伪造的测量：`solve --model formal-ai` 在拥有 `solve` 的这个仓库的真实任务上，是否正在变好。

由此产生的提交带有四个 Formal AI trailer 以及证据包（[#2229](https://github.com/link-assistant/hive-mind/issues/2229)、[#2230](https://github.com/link-assistant/hive-mind/pull/2230)、v2.24.0）：

```
Formal-AI-Session: ses_…
Formal-AI-Model: formal-ai
Formal-AI-Evidence: dev/log/self-authored/issue-<n>/evidence
Formal-AI-Pull-Request: https://github.com/link-assistant/hive-mind/pull/<n>
```

分支上的每一个提交都由 `github-actions[bot]` 署名。身份是通过 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` 设置的，而不是通过配置文件，因此无论挂载的是谁的 `HOME`，它在容器内都成立（`experiments/issue-2233/probe-git-identity.sh` 测量了这一点）。

有四个标志是刻意选定的，而非沿用默认：

| 标志                                       | 原因                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--attribution formal-ai`                  | trailer 和证据包正是这件事的意义所在，因此强制开启，而不是交给 `auto` 去决定。                                                                   |
| `--no-auto-restart-until-mergeable`        | 默认是开启的。若保持开启，一次运行会盯着 pull request 的检查并不断重启模型直到全绿，最长可达 24 小时。下面的失败策略规定：那是_下一次_运行的事。 |
| `--no-auto-restart-on-uncommitted-changes` | 默认是开启的。若保持开启，模型留下的每个未提交文件都会让它重启，一次运行中最多再多五个会话。失败策略同样适用：重试是下一次运行。                 |
| `--log-dir`                                | 会话日志通过 bind mount 带出容器，并作为工作流产物上传，因此即使根本没有开出 pull request 也能读到它。                                           |

### 镜像、二进制文件与 Formal AI 自身的状态

- 脚本显式拉取 `konard/hive-mind:<version>`，遇到镜像仓库超时会在 15 秒、30 秒、1 分钟和 2 分钟后重试，因此容器运行的 hive-mind 与旁边的脚本是同一版本。如果镜像仓库报告选定的镜像不可用，草稿会以 `DRAFT_IMAGE_UNAVAILABLE` 失败。发布带版本号的发行镜像，或通过可复用工作流的 `image` 输入或 `FORMAL_AI_DRAFT_IMAGE` 变量显式指定兼容镜像，然后重新运行草稿。如果无法拉取显式指定的镜像，请检查镜像引用和运行器对镜像仓库的访问权限。
- 拉取成功后必须返回唯一且完整的镜像摘要。脚本按摘要从指定仓库启动镜像，之后移动标签也不会改变实际运行的镜像。摘要缺失或相互冲突时，准备阶段会报错 `DRAFT_IMAGE_RECEIPT_UNCONFIRMED` 并停止。仓库拒绝访问时会报错 `DRAFT_IMAGE_ACCESS_DENIED`。重试前请核对运行器的仓库访问权限和镜像引用。若拉取期间超过时限，下载仍可能在后台完成，但本次尝试不会启动求解器。
- 会话启动的 Formal AI 服务器会在其自己的主目录下获得 `FORMAL_AI_CACHE_DIR`。Formal AI 仍会在克隆中写入 `data/cache/derivations/`，因此该目录与 `.formal-ai/` 一样，被排除在未提交更改检查之外，也不会被保存到 `recovery/<branch>` 分支：那是工具的状态，不是用户的工作。
- 容器以 `--rm` 启动，因此失败评论从不指向容器内的路径，而是链接到工作流运行，其产物中保存着会话日志。
- 工作流将草稿作业的重试截止时间传入容器，并预留 30 秒处理失败。直接调用 `scripts/formal-ai-draft.mjs` 时，可用 `HIVE_MIND_DEADLINE_AT_MS` 传入调用方的绝对 Unix 截止时间（毫秒）。对于 20 分钟的尝试，脚本默认从进程启动起计时 19 分 30 秒，镜像拉取也计入其中。脚本将截止时间及 `HIVE_MIND_INITIAL_TRANSIENT_ERROR_DELAY_MS`、`HIVE_MIND_MIN_TRANSIENT_ERROR_DELAY_MS` 和 `HIVE_MIND_MAX_TRANSIENT_ERROR_DELAY_MS` 的覆盖值传给 `solve`。

### pull request 上的检查

用默认令牌开出的 pull request 不会启动 `pull_request` 运行，而在其分支上派发的检查不属于任何 pull request。因此 `report-checks` 作业把每个派发的运行作为提交状态（`dispatched / release.yml`，……）发布在草稿的头提交上，并在运行结束前持续更新，让草稿显示自己的检查。

派发步骤把原始提交、分支和运行链接传给 `report-checks`。如果 GitHub 没有返回运行详情，报告程序必须在观察期内找到唯一匹配的派发记录。没有匹配或匹配不唯一时，检查不会标记为成功。如果写入状态后未收到确认，报告程序会先核对原始提交上该上下文的最新状态，仍无法确认时才报告写入结果不明。

`--auto-merge` 和 `--auto-close-pull-request-on-fail` 永不传入。两者默认都是关闭的；`tests/formal-ai-draft-2233.test.mjs` 断言它们始终缺席，因为打开其中任何一个都会悄悄破坏失败策略。

## 失败策略

这是动手改草稿之前该读的部分。

1. **失败的草稿保持开启且保持红色。** 不去修它，也不去回滚它。它等待后来的某次运行成功。红色本身就是测量结果；用手把它变绿就毁掉了这次测量。
2. **草稿绝不被人工修正后合并。** 会话结束后工作流会把 pull request 重新置为草稿（solve 在会话末尾会把它标记为 ready-for-review，见 [#2123](https://github.com/link-assistant/hive-mind/issues/2123)/[#2182](https://github.com/link-assistant/hive-mind/issues/2182)），而 GitHub 拒绝合并草稿。如果某个草稿恰好包含正确的改动，正确的做法是在 issue 中记下这一点，并让一次正常的运行产出一个正常的 pull request——而不是采纳这条草稿分支。
3. **糟糕的草稿被关闭，缺陷记在元算法头上。** 不在分支上打补丁。新 issue 里要回答的问题是"算法为什么会产出这个"，而不是"我怎么把这个 diff 改对"。在新 issue 中链接已关闭的草稿及其会话日志。
4. **草稿分支上永远不会落下人类提交。** 人类提交会让这条分支不再能作为证据：再也说不清模型究竟产出了什么。如果一条分支需要人类提交，那它就该是另一条分支。

草稿可通过 `formal-ai-draft` 标签（若该标签不存在，工作流会在首次使用时创建）以及分支名 `issue-<number>-<suffix>` 识别。

## 设置

无需配置凭据。所有写入工作流使用同一个解析器：GitHub App（变量 `AUTOMATION_APP_ID` 和 secret `AUTOMATION_APP_PRIVATE_KEY`）→ 一个 secret `AUTOMATION_TOKEN` → 内置 `github.token`。采用首个可用层。个人令牌需要 contents、issues、pull requests 和 Actions 写入权限。`FORMAL_AI_DRAFT_IMAGE` 仍为可选变量（默认 `konard/hive-mind:<version>`）。

默认令牌创建的 pull request 可以产生等待批准的检查。草稿工作流立即通过 `dispatch-checks`，在草稿分支以 `mode=checks` 启动 `release.yml`、`security.yml`、`links.yml` 和 `workflows.yml`。发布必须显式选择发布模式且位于 `main`。缺少可选凭据不会跳过尝试；摘要注明使用的层。每日健康检查统计过去七天实际执行的尝试。如果最近五次草稿运行的决定代码或主要结果相同，检查也会失败。报告链接到确切的运行和作业。较早的运行使用标明来源的旧式注解。

手动触发的运行单独统计。求解器启动前的准备失败和无效的结果凭据均不计入实际执行次数。只有完整搜索所有未关闭的议题且没有找到匹配项时，报告才会建议新建议题。

`.github/actions/` 中的本地操作实现了 [link-foundation/.github#1](https://github.com/link-foundation/.github/issues/1) 中讨论的接口。已发布的令牌操作仍缺少显式授权参数 `repository-operations` 和独立的 `can-delete-repositories` 输出。在共享操作支持所需的输入和输出之前，请保留本地检查。

## 从另一个仓库运行草稿

该工作流可复用（`workflow_call`），因此 `link-assistant/formal-ai` 可以在发布前用真实 issue 试验一个构建：

```yaml
jobs:
  draft:
    uses: link-assistant/hive-mind/.github/workflows/formal-ai-draft.yml@main
    with:
      issue_number: '42'
      formal_ai_binary_artifact: formal-ai-linux-x64
    secrets: inherit
```

| 输入                        | 含义                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `issue_number`              | 调用方仓库中要起草的 issue。若调用方本身在 `issues: opened` 上运行则省略。                                          |
| `image`                     | 用来替代 `konard/hive-mind:<version>` 的 hive-mind 镜像。                                                           |
| `formal_ai_binary_artifact` | 调用运行中某个产物的名称，其中包含名为 `formal-ai` 的文件。它以只读方式挂载到镜像的 `/usr/local/bin/formal-ai` 上。 |
| `hive_mind_repository`      | 检出其草稿脚本的仓库（默认 `link-assistant/hive-mind`）。                                                           |
| `hive_mind_ref`             | 该仓库要检出的 ref（默认：其默认分支）。                                                                            |

该二进制文件必须能在镜像的 Ubuntu 基础（glibc）上运行。被调用时，工作流不会派发本仓库的检查，也不会运行其健康检查；本仓库的 `issues: opened` 照常工作。

## 如何退出与重跑

- 在 issue 模板中加上 `no-formal-ai-draft` 标签，或在开出 issue 之前给它打上该标签，即可抑制这次尝试。
- 由机器人开出的 issue 会被跳过：两套自动化互相投喂产生的是噪声，不是证据。
- 要对某个 issue 重新尝试，请手动运行工作流（`Actions → Formal AI Draft → Run workflow`）并填入 issue 编号。手动重放会被当作一次全新的 `opened` 事件。

## 如何读一个失败的草稿

Actions 产物 `formal-ai-draft-session-<issue>` 保存经过敏感信息清理的 solve 日志和 `formal-ai-draft-outcome.json`，保留 30 天。即使 `--attach-logs` 的可选外部发布失败，Actions 仍可保留会话日志。尝试注解记录主要原因，最终注解记录产物上传情况和所含的 solve 日志数量。

### 共享结果契约

JSON 架构标识为 `hive-mind/formal-ai-draft-outcome/v1`。启动器在退出前将 `formal-ai-draft-outcome.json` 写入日志目录，并设置 `draft_outcome` 步骤输出。可复用工作流在该输出中加入 Actions 上传凭据。产物内的 JSON 在上传前生成，其 Actions 状态为 `unconfirmed`。最终注解和工作流输出记录产物 URL。

- `primary` 记录稳定代码、失败阶段和易读的消息。
- `task` 记录目标、要求的仓库改动、尝试类型、文件差异和验收状态。成功退出且含实现改动的差异可供评审。验收仍需独立验证。
- `solver` 和 `process` 记录求解器终态及其来源、进程是否启动、退出码和信号。旧镜像的观察结果标为 `legacy-log`。
- `runtime` 记录工作流源版本、镜像、求解器和客户端版本、实际服务的后端及所挂载 Formal AI 二进制文件的 SHA-256。
- `infrastructure` 记录基础设施状态，以及开始产生效果前推迟执行时未完成的前置条件。
- `evidence` 和 `links` 记录可选外部发布结果、Actions 产物状态及运行和作业 URL。

健康检查按结构化主要原因归组。只有旧式注解的运行使用标明来源的兼容路径。无法读取的差异仍待验证。仅含日志、求解器占位文件或会话元数据的差异不会获得实现计分。

Formal AI 调用方可使用 `src/lib/github/automation/release/formal-ai-draft-outcome.mjs` 的 `parseDraftOutcome` 读取 `draft_outcome` 或 JSON 文件。上传后运行 `scripts/formal-ai-draft-evidence.mjs --finalize` 发布最终凭据。通过 `FORMAL_AI_DRAFT_ARTIFACT_STATUS`、`FORMAL_AI_DRAFT_ARTIFACT_URL` 和 `FORMAL_AI_DRAFT_SESSION_LOGS` 传入上传状态、URL 和已清理日志的数量。通过作业上下文设置 `RUNNER_NAME` 以取得数字作业链接。调用方负责验证和报告结果。 [Formal AI #1488](https://github.com/link-assistant/formal-ai/issues/1488)

`makeDraftOutcome` 接受 `formal-ai-hive-client-outcome/v1` 推迟凭据及 `started: false` 的进程状态。凭据必须证明效果未被申领，执行和作者计分均为零。验证无需改动的续跑时，传入 `attemptKind: 'continuation'`、已确认的空差异或纯诊断差异，以及同一不可变修订上必要检查均通过的可信凭据。首次尝试无改动时不会获得实现或验收计分。 [Formal AI #1485](https://github.com/link-assistant/formal-ai/issues/1485)

10 月 30 日回放使用 solve 2.39.9 和 Formal AI 0.355.15。该次尝试没有产出实现，以 `planned_not_executed` 和退出码 5 结束。可选的 gist 和共享仓库上传返回 HTTP 403，PR 分支回退方案成功，Actions 保留了会话产物 `12990367865`。原始 issue 的截图显示 Dependabot PR 列表及发起的 Hive 运行。回放未确定 Dependabot 故障的原因。 [原始 issue](https://github.com/link-assistant/hive-mind/issues/3863) · [确切的作业](https://github.com/link-assistant/hive-mind/actions/runs/41081977243/job/124153176671)

分支上的 `dev/log/self-authored/issue-<n>/evidence` 保存着 `agent-stream.jsonl` 和 `session-id.txt`——那是模型自己对所做之事的记录，而不是 Hive Mind 对它的概述。

## 当 formal-ai 发布其 composite action 之后

[Issue #2233](https://github.com/link-assistant/hive-mind/issues/2233) 要求安装 `link-assistant/formal-ai` 正从其 `self-authored-pull-request.yml` 中重新打包出来的那个可复用 action。该 action 尚未发布——撰写本文时的证据见 [`docs/case-studies/issue-2233/`](case-studies/issue-2233/README.md)。`uses:` 不接受表达式，因此没有办法写出一个在该 action 出现当天就自动采用它的工作流。

替换只是一步。把 `.github/workflows/formal-ai-draft.yml` 中的 `Open the Formal AI draft` 步骤换成一个 `uses: link-assistant/formal-ai@<tag>` 步骤，并把今天由脚本组装的同一批输入交给它。其余的一切——触发条件、跳过判定、concurrency 分组、失败策略、产物——都与由谁来执行这次尝试无关。请保留 `src/lib/github/automation/formal-ai-draft.mjs` 及其测试：_是否_尝试这一判定属于 Hive Mind，而不属于那个 action。
