# AI 驱动开发的 CI/CD 最佳实践 (languages: [en](CI-CD-BEST-PRACTICES.md) • zh • [hi](CI-CD-BEST-PRACTICES.hi.md) • [ru](CI-CD-BEST-PRACTICES.ru.md))

本文档描述了能够显著提高 AI 驱动开发工作流质量和可靠性的 CI/CD 最佳实践。经过正确配置后，Hive Mind AI 求解器将被强制与 CI/CD 检查进行迭代，直到所有测试通过，从而确保代码质量达到最高标准。

## 为什么 CI/CD 对 AI 开发如此重要

Hive Mind 的 AI issue 求解器被指示关注每个 pull request 中的 CI/CD 检查。这创建了一个强大的反馈循环：

1. **AI 创建解决方案** - 求解器根据 issue 需求生成代码
2. **CI/CD 验证解决方案** - 自动化检查验证代码质量
3. **AI 迭代直到通过** - 求解器修复问题直到所有检查通过
4. **质量得到保证** - 没有代码可以在未通过所有关卡的情况下合并

无论团队由人类、AI 或两者共同组成，这种方法都能确保一致的质量。

## 推荐的 CI/CD 模板

这些语言模板包含 CI/CD 工作流。

| 语言                  | 模板仓库                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript/TypeScript | [js-ai-driven-development-pipeline-template](https://github.com/link-foundation/js-ai-driven-development-pipeline-template)                   |
| Rust                  | [rust-ai-driven-development-pipeline-template](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template)               |
| Python                | [python-ai-driven-development-pipeline-template](https://github.com/link-foundation/python-ai-driven-development-pipeline-template)           |
| Go                    | [go-ai-driven-development-pipeline-template](https://github.com/link-foundation/go-ai-driven-development-pipeline-template)                   |
| C#                    | [csharp-ai-driven-development-pipeline-template](https://github.com/link-foundation/csharp-ai-driven-development-pipeline-template)           |
| Java                  | [java-ai-driven-development-pipeline-template](https://github.com/link-foundation/java-ai-driven-development-pipeline-template)               |
| C/C++                 | [cpp-ai-driven-development-pipeline-template](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template)                 |
| PHP                   | [php-ai-driven-development-pipeline-template](https://github.com/link-foundation/php-ai-driven-development-pipeline-template)                 |
| Swift                 | [swift-ai-driven-development-pipeline-template](https://github.com/link-foundation/swift-ai-driven-development-pipeline-template)             |
| Kotlin                | [kotlin-ai-driven-development-pipeline-template](https://github.com/link-foundation/kotlin-ai-driven-development-pipeline-template/tree/main) |

> **提示：** 您不必手动挑选模板。运行 `fix <repository-url> --ci-cd`（参见[自动 CI/CD 修复](#自动-cicd-修复)），Hive Mind 会检测仓库使用的语言并为您选择匹配的模板。

## 关键 CI/CD 原则

> **固定托管运行器的操作系统版本。** `ubuntu-latest` 等可变别名可能在仓库
> 没有任何变更的情况下切换操作系统主版本，并产生迁移通知。请使用
> `ubuntu-24.04` 等明确且受支持的标签，再通过专门的兼容性 PR 完成升级。

### 1. 仅对相关文件变更运行检查

**仅在相关文件发生变更时触发检查。** 这可以大幅降低 CI 成本和运行时间。

在工作流开始时使用 `detect-changes` 任务来确定哪些文件类别发生了变更：

```yaml
jobs:
  detect-changes:
    runs-on: ubuntu-24.04
    outputs:
      code-changed: ${{ steps.changes.outputs.code }}
      docs-changed: ${{ steps.changes.outputs.docs }}
      docker-changed: ${{ steps.changes.outputs.docker }}
      workflow-changed: ${{ steps.changes.outputs.workflow }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2
      - name: Detect changes
        id: changes
        run: node scripts/detect-code-changes.mjs
```

然后根据相关输出设置每个任务的条件：

```yaml
test-suites:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.code-changed == 'true' || needs.detect-changes.outputs.workflow-changed == 'true'
  # ...

validate-docs:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docs-changed == 'true'
  # ...

docker-pr-check:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docker-changed == 'true' || needs.detect-changes.outputs.workflow-changed == 'true'
  # ...
```

**"代码变更"检测中应排除的内容：**

- Markdown 文件（`*.md`）— 仅文档变更不需要 changeset 文件
- `.changeset/` 文件夹 — changeset 元数据不是代码
- `data/` 和 `experiments/` 文件夹 — 非生产内容
- `.gitkeep` 文件 — 无功能影响的占位符文件

**变更时始终触发检查的内容：**

- 源代码文件（`.mjs`、`.ts`、`.py`、`.rs`、`.go` 等）
- `package.json` / 依赖清单
- CI/CD 工作流文件（`.github/workflows/*.yml`）
- `Dockerfile` 和相关基础设施文件

#### 提交检查与待审查检查

- **提交层（`synchronize`）** 对发生变更的软件包运行代码检查、类型检查和快速单元测试，草稿 PR 也运行。关键路径以 5–10 分钟为目标。
- **待审查层（`ready_for_review`）** 运行耗时的单元测试、集成测试和端到端测试。先以草稿方式打开 PR，需要完整检查时再将其标记为可供审查。

省略 `opened`、`reopened` 和 `edited`。新提交后如需重跑完整检查，可将 PR 转回草稿再标记为可供审查，或手动触发检查。在 `main` 上保留完整的发布验证，并为手动运行提供独立的仅检查模式。

```yaml
on:
  pull_request:
    types: [synchronize, ready_for_review]
  push:
    branches: [main]
  workflow_dispatch:
```

待审查运行验证触发它的修订版本。如果合并前必须完成完整验证，则应要求当前修订版本通过完整检查，单次提交层检查通过不足以满足要求。手动运行时须选定目标 PR 的修订版本或合并结果。

#### 根据工作区依赖图选择单体仓库的测试

让规划任务读取工作区清单（例如各软件包的 `package.json`），将变更的路径映射到所属软件包。

- 软件包自身发生变化时，运行该包的单元测试。
- 选择集成测试时，从每个变更的软件包沿依赖图反向遍历。测试变更的包及其所有传递依赖方，即使图中有环，每个包也只访问一次。
- 遇到无法归类的路径、无法确定依赖图或无法确定差异时，运行全部套件。将锁文件、工作区配置和共享测试设置等公共输入明确归为影响所有包的变更。

规划任务输出 JSON 任务矩阵，空选择输出 `[]`。用输出控制任务是否运行以及如何分片。例如，`test-db` 可包含 `[{ "package": "api", "shard": "1/2" }, { "package": "api", "shard": "2/2" }]`。

```yaml
test-db:
  needs: [plan]
  if: ${{ !cancelled() && needs.plan.outputs.test-db != '[]' && (github.event_name != 'pull_request' || github.event.action == 'ready_for_review') }}
  strategy:
    matrix:
      include: ${{ fromJSON(needs.plan.outputs.test-db) }}
  # ...
```

#### 从最后一个通过的提交开始比较 push

**只比较最新一次 push 差异的检查，会让红色的 `main` 变绿，而缺陷依然存在。** 在 issue #4221 中，两次通过网页编辑 `README.md` 的提交导致 lint 和翻译同步检查失败。下一次 push 是一个合并提交，修改的是其他文件，因此同步检查只比较了这次 push 并通过了。对于 `push`，只有当 `before` 在同一 workflow 中有成功的运行时，才保留 `before..after` 范围。否则，将范围扩大到最近一个有成功运行的祖先提交（`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`）；如果无法验证任何通过的提交，则保留 push 范围，绝不缩小。将选定的基准作为输出（`compare-base`）发布，并传给每个基于差异的检查。

### 2. 文件大小限制

**每个代码文件强制执行最多 1000-1500 行的限制。**

此约束对 AI 和人类开发者都有好处：

- AI 模型可以在上下文窗口内读取和理解整个文件
- 人类可以在不产生认知过载的情况下浏览和理解文件
- 强制模块化、组织良好的代码架构

CI 中的示例强制执行（bash）：

```bash
find src/ -name "*.mjs" -type f | while read -r file; do
  line_count=$(wc -l < "$file")
  if [ "$line_count" -gt 1500 ]; then
    echo "ERROR: $file has $line_count lines (limit: 1500)"
    echo "::error file=$file::File has $line_count lines (limit: 1500)"
    exit 1
  fi
done
```

**将文件大小 ESLint 规则与 CI 检查同步**，在 CI 之前在本地捕获违规：

```js
// eslint.config.mjs
{
  rules: {
    'max-lines': ['error', { max: 1500 }]
  }
}
```

#### 通过只能收紧的基线引入行数限制

对于已有仓库，在提交的 JSON 中只记录超过上限的受跟踪文件，键为路径，值为行数，例如 `{ "src/legacy.mjs": 1830 }`。每条记录的行数就是该文件的上限。拒绝超限的新文件，以及超过自身基线上限的增长。使用 `--update` 将上限降低到当前行数，并移除已删除或已符合常规上限的条目。缩减文件与更新基线应一起提交。审查基线变更时与目标分支比较，防止提高上限或新增条目绕过检查。

新文件从第一天起遵守常规限制，已有大文件可以分多个 PR 拆分。参见[可运行示例](../examples/ci-cd-pull-request-tiers/README.md)。

### 3. 自动化代码格式化

一致的格式消除了风格争论并减少了 diff 噪音：

| 语言                  | 工具                          |
| --------------------- | ----------------------------- |
| JavaScript/TypeScript | ESLint + Prettier             |
| Rust                  | rustfmt                       |
| Python                | Ruff                          |
| Go                    | gofmt                         |
| C#                    | dotnet format                 |
| Java                  | Spotless (Google Java Format) |
| C/C++                 | clang-format                  |
| PHP                   | PHP CS Fixer                  |
| Swift                 | `swift format`                |
| Kotlin                | ktlint                        |

所有模板都包含在每次提交前自动运行格式化工具的 pre-commit 钩子。

### 4. 静态分析与代码检查

在代码到达审查之前捕获 bug 并强制执行模式：

| 语言                  | 工具                                          |
| --------------------- | --------------------------------------------- |
| JavaScript/TypeScript | ESLint（严格规则）                            |
| Rust                  | Clippy（pedantic + nursery）                  |
| Python                | Ruff + mypy                                   |
| Go                    | go vet + staticcheck                          |
| C#                    | .NET 分析器（警告视为错误）                   |
| Java                  | SpotBugs（最大力度）                          |
| C/C++                 | clang-tidy + cppcheck（警告视为错误）         |
| PHP                   | PHPStan（最高级别）                           |
| Swift                 | 将编译器警告视为错误（`-warnings-as-errors`） |
| Kotlin                | Detekt                                        |

### 5. 快速失败任务排序

**在慢速检查之前运行快速检查**，以提供最快的反馈：

```
快速检查（每个约 7-30 秒）：     慢速检查（每个约 1-10 分钟）：
├── test-compilation            ├── test-suites（单元测试）
├── lint（格式 + ESLint）       ├── test-execution（集成测试）
└── check-file-line-limits      ├── docker-pr-check
                                └── helm-pr-check
```

将慢速检查置于快速检查之后：

```yaml
test-suites:
  needs: [test-compilation, lint, check-file-line-limits]
  if: |
    always() &&
    !cancelled() &&
    !contains(needs.*.result, 'failure') &&
    needs.test-compilation.result == 'success' &&
    needs.lint.result == 'success' &&
    needs.check-file-line-limits.result == 'success'
```

#### 控制任务时长并优先启动耗时最长的工作

规模较大的任务以 5–30 分钟为目标。让快速检查保持简短，并根据实测用时拆分长测试套件，例如使用 `--shard i/n`。显式设置 `timeout-minutes`，并在工作流测试中检查 30 分钟上限，为有文档说明的例外指定任务名称和数值上限。对可复用工作流，检查被调用工作流内的任务。

在一个任务内，用数量受限的执行进程将独立工作按实测用时降序启动。先启动最长的工作，再用短工作填充空闲位置。并行度应符合运行器的 CPU、内存和服务容量。按依赖顺序处理有依赖关系的工作，并传递故障。

### 6. 基于 Changeset 的版本控制

所有模板使用 changeset 系统，该系统：

- **消除合并冲突** - 每个 PR 创建一个独立的 changeset 文件
- **自动化版本升级** - 合并时最高升级类型获胜
- **生成变更日志** - 发布说明自动编译
- **支持语义化版本** - patch/minor/major 升级是明确的

| 语言                  | 工具                                    |
| --------------------- | --------------------------------------- |
| JavaScript/TypeScript | @changesets/cli                         |
| Rust                  | changelog.d + 自定义脚本                |
| Python                | Scriv                                   |
| PHP                   | changelog.d + 自定义脚本                |
| C/C++                 | changelog.d + 自定义脚本                |
| Swift                 | 每个 PR 的 changeset + SwiftPM Git 标签 |
| Kotlin                | Gradle changeset                        |
| Go、C#、Java          | 自定义 changeset 工作流                 |

**免除仅文档 PR 的 changeset 要求：**

```yaml
changeset-check:
  needs: [detect-changes]
  if: github.event_name == 'pull_request' && needs.detect-changes.outputs.any-code-changed == 'true'
```

仅文档变更（更新 `.md` 文件）不应需要版本升级。

### 7. 验证实际合并结果

**CI 必须测试实际将被合并的内容，而非过期的 PR 快照。**

当针对基础分支开启 PR 后，若基础分支收到新提交，GitHub 合并预览可能变得过期。在运行检查之前模拟新合并：

```yaml
- name: Simulate fresh merge with base branch (PR only)
  if: github.event_name == 'pull_request'
  env:
    BASE_REF: ${{ github.base_ref }}
  run: |
    git config user.email "github-actions[bot]@users.noreply.github.com"
    git config user.name "github-actions[bot]"
    git fetch origin "$BASE_REF"
    BEHIND_COUNT=$(git rev-list --count HEAD..origin/$BASE_REF)
    if [ "$BEHIND_COUNT" -gt 0 ]; then
      git merge origin/$BASE_REF --no-edit || \
        (echo "::error::Merge conflict! PR must be rebased before merging." && exit 1)
    fi
```

这确保了 lint、文件大小和其他检查验证的是最终合并状态。

### 8. Pre-commit 钩子

本地质量关卡防止损坏的提交到达 CI：

1. 格式检查和自动修复
2. Lint 和静态分析
3. 类型检查（适用时）
4. 文件大小验证
5. 密钥检测

这种"左移"方法立即捕获问题，而不是等待 CI。

钩子只在安装了它们的地方运行。在 `main` 上的网页编辑永远不会运行它们（issue #4221），因此 CI 必须对整个文件树运行同样的检查，例如 `npm run format:check` 或 `pre-commit run --all-files`。

### 9. 发布自动化

自动化发布工作流确保：

- **无需手动版本管理** - 版本自动更新
- **OIDC 受信发布** - CI 中无需 API token（npm、PyPI、crates.io）
- **仅验证通过的发布** - 所有检查必须在发布前通过
- **双触发模式** - 自动（合并时）和手动（工作流调度）
- **将版本升级直接提交到默认分支** - 发布任务以 `github-actions[bot]` 身份把生成的版本提交（包元数据、锁文件、changelog、已消费的 changesets）直接推送到 `main`；若该提交修改了发布元数据以外的任何内容则立即失败。不要让它经由自动合并的发布拉取请求：那样每次发布都会多出一个拉取请求和一个分支（禁止删除的规则集会永久保留它），而失败的运行会留下一个需要有人关闭的未关闭发布拉取请求
- **被规则拒绝的推送应修改规则，而不是修改工作流** - 当仓库规则拒绝版本推送时，让发布带着规则的输出失败，并修复规则（删除它，或将 `github-actions` 添加为绕过者）。竞争失败时的 rebase 重试路径，是针对打印同一个词的另一种拒绝的不同恢复方式（参见原则 10）
- **等待注册表实际需要的时间，绝不通过重新发布来确认** - `npm publish` 可能在 `npm view` 看到该版本之前几分钟就已成功。2026 年 9 月，Hive Mind 的延迟从 2–9 秒增加到 99–377 秒，2.35.1 用了 874 秒（issue #2923）。330 秒的窗口让一次成功的发布变成了红色运行，且没有 GitHub release、Docker 镜像和 Helm chart。根据实测数据并留出充足余量来设定窗口（`experiments/npm-publish-lag-2923.mjs` 通过 Sigstore 证明测量延迟），在日志中记录每次等待的时长，并把 `E409 Cannot publish over previously staged version` 视为“已经发布”，而不是失败
- **根据所有产物而不仅是注册表来判断“是否有内容需要发布”** - 如果任务在发布之后中断，下一次推送会看到 npm 上已有该版本，从而永久跳过发布。同时检查 GitHub release，缺失时在不升级版本的情况下重新执行发布；查询失败意味着“未知”，永远不会触发发布

**禁止在 PR 中手动更改版本** — 所有版本升级应由 CI 发布工作流管理：

```yaml
version-check:
  if: github.event_name == 'pull_request'
  steps:
    - name: Check for version changes in package.json
      run: node scripts/check-version.mjs
```

### 10. 并发控制

**将可取消的只读检查与不可取消的写入任务分开。** 当工作流同时包含这两类任务时，应在任务级别配置并发控制：

```yaml
jobs:
  lint:
    # 加入任务标识（以及适用的 matrix 值），使无关检查保持并行，
    # 同时让新运行仅替换对应的过时检查。
    concurrency:
      group: check-${{ github.workflow }}-${{ github.ref }}-${{ github.event.action == 'synchronize' && github.event.action || github.run_id }}-lint
      cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}
    # ...

  deploy:
    needs: [lint]
    if: ${{ !cancelled() && needs.lint.result == 'success' }}
    # 所有写入 main 或外部部署目标的任务都使用同一个仓库级分组，
    # 即使这些任务位于不同的工作流中。
    concurrency:
      group: main-writer-${{ github.repository }}-main
      cancel-in-progress: false
    # ...
```

- **只读任务：** 取消已被取代的提交层检查以降低运行器负载。保留待审查 PR 和 `main` 各修订版本的完整检查。为每个任务使用不同后缀；加入相关 matrix 值，使不同的 matrix 项仍可并行运行。
- **依赖写入任务：** 使用 `needs` 并要求前置检查成功。前置任务被取消后，其写入任务不得启动。
- **活动写入任务：** 为所有发布、部署、打标签、生成内容推送及其他写入任务使用同一个仓库级分组，并设置 `cancel-in-progress: false`。已启动的写入任务会完成，下一个写入任务在队列中等待，即使它来自另一个工作流文件。
- **工作流范围：** 只有在事件无法发布、部署或修改仓库状态时，才允许取消整个工作流。取消工作流也会中断正在运行的写入任务。

默认情况下，一个并发分组最多保留一个运行中任务和一个待处理任务；新的待处理写入任务会替换旧的待处理任务。如果队列中的每次写入都必须执行，请在写入任务的并发配置中加入 `queue: max`（最多可等待 100 个任务）。`queue: max` 不能与 `cancel-in-progress: true` 同时使用；执行顺序依据任务开始等待的时间，而非工作流触发顺序，因此写入任务应保持幂等。

在任务条件中使用 `!cancelled()` 而非 `always()`，以便取消操作正确地在任务图中传播。单独使用 `always()` 可能导致下游工作在取消后仍继续运行。

**串行化只决定写入任务的顺序，并不会替它们执行 rebase。** 并发分组决定每个写入任务_何时_运行，而不是它检出了_什么_。`actions/checkout` 检出的是 `github.sha`——触发该次运行的提交——因此队列中的第二个写入任务在第一个任务落地的瞬间，就已经落后目标分支一个或多个提交，其推送会被拒绝：

```
 ! [rejected]        main -> main (non-fast-forward)
```

缺少这一条时，上面的建议只是把“两个写入任务相互冲突”变成“第二个写入任务必然失败”——这更好，因为它是确定且显眼的，但发布仍然是坏的。`link-foundation/browser-commander` 严格实现了该分组（三个工作流文件中的三个语言发布任务，时间上完全没有重叠），其三次发布中仍有两次止于这一行。每次运行看起来都像普通的不稳定 CI，于是损失在无人察觉中累积：crates.io 上的 Rust crate 已经到了 0.10.11，而 `main` 上的 `Cargo.toml` 仍写着 0.9.0；Python 包则根本没有发布过，因为任务死在了排在发布步骤之前的 changelog 推送上。

**不要用 checkout 的 `ref: main` 来“修复”它。** 那样只是让拒绝消声，转而去构建、测试并发布一棵 CI 从未验证过的代码树，而日志里对此只字不提。拒绝才是诚实的结果；缺少的是恢复手段。

**为每个写入任务提供一个先分类拒绝、再 rebase 重试的推送。** 仓库规则集的拒绝（GH006、GH013——“Changes must be made through a pull request”）同样会打印 `[rejected]`，而再多次 rebase 也无法满足规则；应改为带着规则的输出失败，以便修复规则（参见原则 9）。重试只会浪费队列名额，并报告错误的原因。

```js
for (let attempt = 1; attempt <= maxAttempts; attempt++) {
  const result = await run('git', ['push', remote, branch]);
  if (result.code === 0) return { pushed: true, attempt };
  // 规则无法通过 rebase 满足：带着规则的输出失败。
  if (isBlockedByRepositoryRule(result)) throw repositoryRuleError({ branch, version, cause: result });
  // 认证、网络、缺失的 remote：rebase 会掩盖真正的错误。
  if (!isNonFastForward(result) || attempt === maxAttempts) throw new CommandFailedError('git', ['push', remote, branch], result);
  await run('git', ['pull', '--rebase', remote, branch]);
}
```

- **在共享分支上永远不要 `--force`，也不要 `--force-with-lease`。** 两者都会把一次失败的竞争变成对前一个写入任务成果的静默删除。rebase 正是关键：较晚的提交必须落在较早的提交之上。
- **rebase 之后，重新计算此前推导出的一切。** 基于过时分支尖端选定的版本号、changelog 条目或标签，可能已被赢得队列的那个写入任务占用。请重新读取状态，而不是重放原有计划。
- **只有推送真正落地后才报告成功。** 在推送确认之前就设置 `version_committed=true` 的步骤，会让下游发布任务基于一个只存在于该 runner 上的提交继续工作。
- **限制重试次数，并在日志中写明原因。** 少量重试配合短暂延迟足以覆盖排队；而针对确实受保护的分支进行无限循环，只会把快速失败拖成漫长失败。

#### 新提交到来时保留完整检查

按工作流和 PR 对提交检查分组，只取消被替代的 `synchronize` 运行。待审查运行和手动运行使用每次运行独有的键，在排队时也能得到保留。推送按 SHA 分组，使 `main` 的每个修订版本都保留自己的检查。

```yaml
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}-${{ github.event_name }}-${{ github.event.action || 'run' }}-${{ (github.event_name == 'pull_request' && github.event.action == 'synchronize' && 'latest') || (github.event_name == 'push' && github.sha) || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}
```

如果在任务级别配置并发，请在键中保留任务和矩阵标识。发布和部署任务继续使用共享且不可取消的组。只有当允许被取消的事件仅运行检查、不发布也不部署时，才可在工作流级别设置取消。参见[语言模板补丁](../examples/ci-cd-pull-request-tiers/README.md)。

### 11. 密钥检测

防止在 CI 中意外泄露凭据：

- 使用 `secretlint` 或 `truffleHog` 等工具包含密钥扫描步骤
- 检测到密钥时立即使 CI 失败
- 永远不要记录环境变量或 token 值

### 12. 文档验证

**像验证代码一样在 CI 中验证文档文件：**

- 检查文件大小限制（例如文档最多 2500 行）
- 验证关键文档中存在必需的章节
- 使用 `lychee` 等工具检查断链

```yaml
validate-docs:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docs-changed == 'true'
  steps:
    - run: node tests/docs-validation.mjs
```

### 13. 容器镜像：每种架构使用原生运行器

**在各自的原生运行器上构建每种架构。** GitHub 为公共仓库提供免费的 arm64 Linux 运行器（`ubuntu-24.04-arm`）。在 x86 运行器上通过 QEMU 模拟 arm64 会慢得多，而且单个任务中的两个构建会串行而非并行执行。

```yaml
build-image:
  strategy:
    matrix:
      include:
        - platform: linux/amd64
          runner: ubuntu-24.04
        - platform: linux/arm64
          runner: ubuntu-24.04-arm
  runs-on: ${{ matrix.runner }}
  steps:
    - uses: docker/build-push-action@v7
      with:
        platforms: ${{ matrix.platform }}
        cache-from: type=gha
        cache-to: type=gha,mode=max
        outputs: type=image,push-by-digest=true,name-canonical=true,push=true

merge-manifest:
  needs: [build-image]
  steps:
    - run: docker buildx imagetools create -t $IMAGE:$VERSION $DIGESTS
```

- **不要使用 `setup-qemu-action`。** 它表示正在模拟架构；请使用原生运行器。
- **为用户使用的每种架构发布镜像。** 单架构镜像会排除 Apple Silicon、Graviton 和 arm CI runners。
- **始终使用缓存。** 在每个构建步骤设置 `cache-from: type=gha` 和 `cache-to: type=gha,mode=max`。
- **绝不要让发布依赖镜像推送。** 先发布 GitHub Release 和语言注册表软件包，再附加已完成的镜像。
- **验证发布内容。** Manifest 应列出所有预期平台，default branch 上的每个 tag 都应有对应的 GitHub Release。

参考实现：[`link-foundation/box`](https://github.com/link-foundation/box) 和 [`link-assistant/hive-mind`](https://github.com/link-assistant/hive-mind)。

### 14. 对 workflows 本身进行 lint

**Pipeline 也是代码，而默认没有任何东西对它做 lint。** Workflow files 会不断积累 shell 引号错误、过于宽泛的 `permissions`、unpinned actions 以及 template-injection 注入点，而 pipeline 中没有任何 job 在查找它们——因为每个 job 都忙着检查应用程序。

在单独的 workflow 中使用两个互补的工具，由 `.github/` 的改动触发：

- [`actionlint`](https://github.com/rhysd/actionlint) — 语法、表达式，以及（最关键的）每个 `run:` 块内部的 shell。
- [`zizmor`](https://docs.zizmor.sh/) — 安全审计：`excessive-permissions`、`unpinned-uses`、`template-injection`、`artipacked`。

```yaml
- uses: docker://rhysd/actionlint:1.7.12
  with:
    args: -color
```

- **以 Docker image 方式运行 actionlint，而不是裸二进制文件。** 该镜像自带 `shellcheck` 和 `pyflakes`。`PATH` 上没有 `shellcheck` 的二进制文件会静默跳过所有 shell 检查并 exit 0——因此本地跑绿了什么也说明不了。正是这一个细节决定了是找到十四个 shell bug 还是一个也找不到。
- 对 zizmor 而言，除非 workflow 运行的所有场景都启用了 code scanning，否则**优先使用 annotations 而非 SARIF**。SARIF 上传在 forks 上会静默失败；annotations 在两种情况下都会明确失败。
- **设置置信度下限，而不是严重性下限。** `--min-confidence medium` 按工具的确信程度过滤，而不是按发现的严重程度。对落在下限以下的内容审阅一次并记录决定，而不是日后才发现下限一直掩盖着一个真实的发现。
- **将 suppressions 限定到单个文件，并写明何时可以移除。** 一刀切的 `ignore` 与完全没有这道关卡毫无区别。

### 15. 审计依赖树

**Code scanning 不审计你的依赖，而 PR 范围内的 dependency review 也不审计你已经拥有的依赖。** 这两个 job 合起来看似完整覆盖，中间却留下一个缺口：CodeQL 分析你的源代码，而 `dependency-review-action` 只在 `pull_request` 上运行，并且只检查 PR *改动过*的依赖。针对某个已固定一年的软件包发布的 advisory，对两者永远不可见，因为没有任何 PR 会碰到那一行。

```yaml
- run: npm audit --package-lock-only --audit-level=high
```

- **按提交时的原样审计 lockfile**（`--package-lock-only`）。它报告的是使用者实际会得到的内容，也无法靠仅在本 runner 上发生的依赖解析把结果变绿。
- **把这个 job 放到 schedule 上**，而不只是放在 push 上。只有定时运行才能发现代码停止变动之后才发布的 advisory。
- **显式设置级别。** 默认值是 `low`，那会让所有人习惯于忽略这个 job；完全不加 flag 与刻意写上 `--audit-level=high` 是两种不同的失败。
- **审计每一个用于安装的 lockfile。** 只审计根 lockfile 的任务会漏掉 workflow 运行 `npm ci` 的嵌套 lockfile。用 `git ls-files '*/package-lock.json'` 找到它们，并为每个 lockfile 单独记录已接受的安全公告（issue #4221）。
- **临时覆盖精确锁定的传递依赖版本。** `command-stream` 曾将 `cross-spawn` 锁定为 `7.0.6`，当时通过 `overrides` 记录（`"cross-spawn": "^7.1.2"`）修复了漏洞（link-foundation/command-stream#242）。向上游报告这一锁定，并在升级到采用已修复依赖的版本后移除覆盖。`command-stream@4` 需要 `cross-spawn@^8.0.0`，可与需要 7.x 的其他软件包并存。

### 16. 在构建之前先证明你能发布

**Pull request 存在的意义是测试代码；向默认分支的 push 存在的意义是产出发布。** 这是两件不同的事，缺失的凭据对它们意味着不同的东西。在 pull request 上它是一个警告——fork 拿不到 secrets，代码依然可以被测试。在默认分支上它就是答案：如果任何一个计划中的发布所需的凭据不可用，此后这次运行做的一切都无法产出发布，花在构建上的每一分钟都是浪费。

把 `preflight` job 放在最前面，让每个发布 job 都 `needs:` 它。

```yaml
release-preflight:
  runs-on: ubuntu-24.04
  permissions:
    contents: read
    id-token: write # 这样探测就能在 `npm publish` 需要之前确认 OIDC 可用
  steps:
    - uses: actions/checkout@v7
    - env:
        PREFLIGHT_MODE: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'release' || 'report' }}
      run: node scripts/preflight-credentials.mjs --mode "$PREFLIGHT_MODE"

release:
  needs: [release-preflight]
  if: ${{ !cancelled() && needs.release-preflight.result == 'success' }}
```

- **用写入去探测，而不是用登录。** ghcr.io 的 token 端点对任何 scope 都返回 200，什么都不校验——随后的 push 才会以 403 失败。docker.io 对匿名的 push scope 请求返回 200，而 `access` 声明只有 pull。开一个 blob 上传会话（`POST /v2/<repo>/blobs/uploads/`）再用 `DELETE <Location>` 取消它：一次往返，什么都不留下，而且这是唯一一种不靠猜测的检查形式。
- **报告每一个失败，而不是第一个。** Preflight 的价值在于一份点名所有缺失凭据的报告。会中断 job 的登录步骤会把其余问题掩盖掉，所以让它 `continue-on-error: true`，由 preflight 脚本来判定。
- **检查可达性，而不只是可写性。** GHCR 的包在首次 push 后是私有的，并且一直私有到有人去点一下；为一个没人能拉取的包继续发布新版本，正是这个 job 要跳过的计算。GitHub 没有暴露查询包可见性的 API（packages REST API 只有 GET/DELETE/restore），所以这是一个手动步骤，流水线只能检测并把它说出来。
- **优先使用 trusted publishing。** 会过期的凭据就是一次等着日历日期到来的发布中断。npm（`id-token: write` + `--provenance`）和 Docker Hub（`DOCKERHUB_OIDC_CONNECTIONID`，不写 `password:`）都支持 OIDC。动手之前先检查 `ACTIONS_ID_TOKEN_REQUEST_URL`——只有在授予了 `id-token: write` 时 runner 才会注入它，这样配置只做了一半时，失败信息说的是权限，而不是 token 请求。
- **匿名地、单独地验证发布结果。** 永远不要让发布依赖于推送的成败（一个失败的镜像不该抹掉一个好的发布），但事后一定要在不带任何凭据的情况下检查：你发布的东西能不能被拉取。带认证的检查测量的是发布者的视角；读者既拿不到那次登录，也得不到善意的假设。
- **报告 `unknown`，而不是猜测。** 超时或返回 HTTP 429 的 registry 并没有说凭据坏了，而一次什么都没能验证的运行也不是通过。要说清楚发生的是哪一种："0 项已验证，3 项未知"是可以行动的，"没有失败"不是。
- **上传之前先测量 tarball。** npm 以 `E413 Payload Too Large` 拒绝了 `@link-assistant/hive-mind` 2.40.0 和 2.40.1（2.40.1 的 tarball 为 249,862,346 字节），而此时所有构建都已通过；这里已知被接受的最大 tarball 是 165,142,849 字节。对实际归档设置低于该值的门禁（`npm pack --dry-run --json | node scripts/check-npm-tarball-size.mjs --stdin`），并列出其中最大的文件。E413 是确定性的，所以第一次就失败，而不是重试。把平台相关的二进制文件作为按平台拆分、由 `optionalDependencies` 固定版本的包发布，就像 `@openai/codex` 那样（#4050，`src/native-codex/PACKAGES.md`）。

### 17. 区分坏掉的 pipeline 和变化了的世界

**一个因为任何提交都无法修复的原因而失败的 job 就是假阴性，它会让所有人习惯于忽略红色。** Issue #2625 在 `main` 上一次发现了四个这样的 job：一个 dependency gate 因为上游发布了新的 major 版本而在每次 push 时失败；一个 cleanup 因为 ruleset 禁止删除分支而每天失败；一个 dispatch 在启动之前就被 GitHub 拒绝；还有一个日志上传把一次拒绝重试了三次。每一个都掩盖了旁边真正的失败。

```yaml
on:
  workflow_dispatch:
    inputs:
      bump_type:
        required: true
        default: patch # 没有它，dispatch API 会返回 HTTP 422
```

- **在 pull request 上按外部状态阻断；在 push 上只发出警告。** “发布了更新的版本”是关于世界的事实，而不是关于提交的事实。让 push 失败会为一个没有破坏任何东西的变更跳过 lint、测试和发布；能够对此采取行动的地方是 pull request。
- **策略拒绝是一个决定，而不是暂时性错误。** `Resource not accessible by integration`（workflow 的 `GITHUB_TOKEN` 不能创建 gist）和 ruleset 的 `Repository rule violations found` 每次尝试都会得到相同的回答。重试 `HTTP 429` 和 `5xx`；对拒绝只报告一次，说明什么能允许它，然后继续。
- **每个通过 API 触发的 workflow 的 input 都需要 default。** `gh workflow run` 无法填写表单：没有 `default:` 的 `required: true` input 会让 GitHub 返回 `HTTP 422: Required input '<name>' not provided`，运行根本不会被创建。用测试确认每个被触发的 workflow 恰好接受调用方传入的 inputs。
- **创建你所依赖的东西，或者容忍它不存在。** 在从未有过该标签的仓库里，`gh pr edit --add-label` 会以 `'<label>' not found` 失败。在第一次使用时创建它（`gh label create`），而不是让一个已经完成工作的运行失败。
- **把日志写到上传步骤查找的位置。** 找不到任何文件的 artifact 步骤会警告 `No files were found with the provided path` 并通过；而那个过早失败的运行——正是 artifact 存在的意义所在——不会留下任何证据。让缺失的日志在测试中大声失败，而不是在生产中悄无声息。
- **说明任务为什么被跳过。** 因上游失败而跳过的下游 workflow 是正确的，但一个静默地什么也没做的绿色运行会被理解为“已测试”。用 `::notice::` 注解输出原因，让它显示在运行摘要中（issue #2923）。
- **一个结果，一条消息。** 日志先说 “recovered and completed successfully”，随后又针对同一个错误说 “❌ Agent reported error”，会把读者引向错误的方向。先计算最终结论，然后只记录真实的内容。
- **绿色的机器人运行也可能卡住。** 只要存在一个打开的分组 pull request，即使它已被更新的主版本取代，Dependabot 也会记录 `Deferring creation of a new pull request` 并以绿色结束（dependabot/dependabot-core#16791）。Pull request #2285 打开了 52 天，积累了 37 条 “Dependabot is rebasing this PR” 横幅，而每天的运行都通过。检查结果而不是退出状态：当机器人 pull request 超过 14 天或带有超过 2 条 rebase 横幅时，Dependabot Health workflow 会失败（issue #4055）。
- **只配置存在的东西。** 对于所有镜像都在本地构建的 compose 文件，Dependabot 的 `docker-compose` 条目匹配不到任何依赖，每次运行都会警告 `groups where no dependencies match`。从仓库本身推导 ecosystem 列表并为其编写测试（issue #4055）。
- **按含义而不是按文本归类重复失败。** 按精确消息给失败分组的健康检查会把 `Could not pull …:2.40.0` 和 `…:2.40.1` 算作两个故障，于是十二次相同的失败永远达不到阈值五。比较之前先去掉版本、id、哈希和路径（issue #4055）。
- **有界地等待异步释放。** 异步数据库连接池在 `close()` 返回之后才在工作线程上关闭连接。紧接着需要“没有打开的句柄”的步骤必须带退避和截止时间轮询，并指出它在等待哪个持有者，而不是第一次检查就失败（issue #4055）。
- **GitHub 截断的响应是暂时性故障，但只有读操作可以重试。** 当 GitHub 以空的或被截断的响应体返回 HTTP 错误时，`gh` 只输出 `unexpected end of JSON input`，不显示状态码。对读操作（`GET`、`gh pr view`、GraphQL 查询）重试这一错误，对写操作不要重试：写操作可能已经生效（issue #2571）。轮询循环也应容忍连续几次失败的轮询，而不是第一次失败就让整个作业失败（issue #4149）。
- **从 dispatch 响应中获取被触发的 run，而不是从列表中查找。** run 创建后，`gh run list --workflow --branch` 可能在几分钟内仍为空。带 `return_run_details: true` 的 `POST …/actions/workflows/{workflow}/dispatches` 会返回 `workflow_run_id` 和 `html_url`。如果仍然找不到 run，就发出警告：dispatch 已成功，收集结果的作业会报告从未开始的 run（issue #4149）。
- **让一次运行写入不可变的缓存键。** CodeQL 的 TRAP 缓存键由 CodeQL 版本和提交 SHA 组成，而 Actions 缓存条目无法覆盖。因此，对未改变的 `main` 进行的定时分析或重新运行会警告 `Failed to save: Unable to reserve cache`。只为 pull request 和某个提交的第一次 push 运行（`github.run_attempt == '1'`）启用 `trap-caching`（issue #4221）。
- **完整解析版本范围，无法判断时按失败处理。** 只理解 `>=X.Y.Z` 的新鲜度检查把 `^22.22.2 || ^24.15.0 || >=26.0.0` 报告为错误。应支持 `||`、交集、连字符、caret、tilde 和 x 范围；无法解析的范围应报告为未解决，而不是兼容（issue #4221）。
- **把已处理的回退记录为警告。** 被后续回退挽救的上传尝试不是错误。❌ 只用于所有回退都失败之后的结果（issue #4221）。
- **不要让第三方 action 的弃用警告进入日志。** `actions/download-artifact@v8` 通过 `unzip-stream` 解压，它调用 `Buffer()`，每次下载都会打印 DEP0005（actions/download-artifact#484）。使用 `skip-decompress: true` 和 `digest-mismatch: error` 下载，用 `NODE_OPTIONS=--throw-deprecation` 运行该 action，使新的警告导致步骤失败，并用一个拒绝绝对路径、`..`、链接和重复文件名的脚本解压（`.github/actions/download-artifact`）。

## 质量强制策略

这些模板实现了纵深防御方法：

```
开发者机器        →    CI/CD 流水线         →    发布
├── Pre-commit 钩子    ├── detect-changes      ├── 所有检查通过
├── 本地测试           ├── version-check       ├── 版本升级
└── IDE 集成           ├── changeset-check     ├── 变更日志更新
                       ├── test-compilation    └── 发布包
                       ├── lint (format+ESLint)
                       ├── check-file-line-limits
                       ├── test-suites
                       ├── test-execution
                       ├── validate-docs
                       └── docker-pr-check
```

每一层捕获不同的问题，确保没有有问题的代码进入生产环境。

## 入门指南

1. 从上面的表格中**选择与您的语言匹配的模板**
2. **将其用作 GitHub 模板**来创建您的新仓库
3. 如果发布需要，**配置密钥**（推荐使用 OIDC）
4. **开始开发**，所有最佳实践均已预先配置

AI 求解器将自动尊重所有已配置的检查并与之迭代，产生比没有 CI/CD 强制的仓库更高质量的输出。

### 在多语言仓库中添加 Swift CI

1. 从 Swift 模板的同一个版本复制 `swift/ci/` 和 `.github/workflows/swift-ci.yml` 到仓库中的相同路径。
2. 添加调用工作流，例如 `.github/workflows/swift-checks.yml`。授予 `contents: read` 权限，调用 `./.github/workflows/swift-ci.yml`，并设置 `mode: embedded` 和 `pipeline-directory: swift/ci`。根据仓库的默认分支和合并队列调整触发条件。[Swift 单体仓库指南和调用示例](https://github.com/link-foundation/swift-ai-driven-development-pipeline-template/blob/main/docs/monorepo.md)
3. 将 `package-directory` 设置为 `Package.swift` 所在的目录。清单位于仓库根目录时使用 `'.'`。在 `source-paths` 中为清单、`Package.resolved`（如果存在）、源代码、测试和共享测试数据逐行指定相对于仓库根目录的路径。
4. 保留现有工作流、Swift 专用检查和发布策略。嵌入模式以只读方式运行 CI。确认 Swift 变更会触发 Linux 和 macOS 检查，仅涉及其他语言的变更会跳过 Swift 编译。

## 自动 CI/CD 修复

对于现有仓库，您无需手动应用这些实践。`fix` 命令可自动完成整个流程：

```bash
fix https://github.com/owner/repo --ci-cd
```

此命令将：

1. **检测仓库使用的语言** — 使用 GitHub Linguist API（`GET /repos/{owner}/{repo}/languages`），按每种语言的字节数排序。
2. **从上面的表格中选择匹配的 CI/CD 模板** — 经过排序，使最常用语言的模板排在最前面。
3. **检查默认分支上每个活动工作流的最新运行**，先枚举工作流清单，按时间读取各工作流的运行，并在本地校验 `head_branch`（GitHub 的工作流分支索引可能滞后）。这样，即使某个繁忙工作流填满 GitHub 合并历史的 1,000 条结果上限，或最新提交只有无关的成功运行，也能发现较早提交上失败的必需工作流，同时不会永久报告已删除工作流的最后一次失败。若清单或单个工作流查询失败，则回退到分页读取合并的分支历史；只有当分支历史没有活动运行时，才精确查询最新提交。
4. **创建一个修复 issue**，列出失败的运行、检测到的语言、推荐的模板以及指向本文档的链接。该 issue 以 **Bug** 类型创建（并附带 `bug` 标签），其标题和正文取自[标准修复模板](https://github.com/link-assistant/web-capture/issues/139)。
5. **将该 issue 移交给 `/solve --development-log --deep-analysis --auto-merge`**，它会持续迭代直到修复被合并。`fix` 自身不消费的每个选项（例如 `--tool`、`--model`、`--think`）都会转发给 `/solve`。

### 为什么该 issue 是 Bug 类型，以及它省略了什么

`--development-log` 会取代模板中已废弃的 case-study 文件夹指令，并将产物收集到 `./dev/log/issues/{issue-id}/pulls/{pull-id}`。无论使用 `--no-solve` 还是只启用部分选项，`/fix` 都不会生成已废弃的段落。`--deep-analysis` 会提供时间线、根本原因、调试输出和上游 issue 报告指引，因此 `fix` 会按条件省略相应段落，避免重复传递。

这种省略之所以不会丢失信息，是因为 `/solve` **仅对 Bug 类型的 issue** 输出根本原因相关的措辞 —— 这正是 `fix` 将 issue 创建为 Bug 的原因。issue 类型按组织配置，标签按仓库配置，因此如果目标仓库两者都不接受，issue 仍会在不带它们的情况下被创建。

任何选项组合都无法恢复已废弃的段落；`--development-log` 是唯一受支持的数据收集流程。其余条件性省略由 `--deep-analysis` 控制。

### 语言 → 模板映射

该命令将检测到的语言映射到模板，规则如下（JavaScript 和 TypeScript 共用一个模板，C、C++ 和 CMake 也共用一个模板）：

| 检测到的语言          | 模板                                                             |
| --------------------- | ---------------------------------------------------------------- |
| JavaScript/TypeScript | `link-foundation/js-ai-driven-development-pipeline-template`     |
| Rust                  | `link-foundation/rust-ai-driven-development-pipeline-template`   |
| Python                | `link-foundation/python-ai-driven-development-pipeline-template` |
| Go                    | `link-foundation/go-ai-driven-development-pipeline-template`     |
| C#                    | `link-foundation/csharp-ai-driven-development-pipeline-template` |
| Java                  | `link-foundation/java-ai-driven-development-pipeline-template`   |
| C/C++, CMake          | `link-foundation/cpp-ai-driven-development-pipeline-template`    |
| PHP                   | `link-foundation/php-ai-driven-development-pipeline-template`    |
| Swift                 | `link-foundation/swift-ai-driven-development-pipeline-template`  |
| Kotlin                | `link-foundation/kotlin-ai-driven-development-pipeline-template` |

没有专用模板的语言（例如 Shell 或 Dockerfile）会在 issue 中列出以供知悉，并推荐最接近的匹配模板。

使用 `--dry-run` 可在不创建 issue 的情况下预览，使用 `--no-solve` 可在不启动 `/solve` 的情况下创建 issue：

```bash
fix owner/repo --ci-cd --dry-run
fix owner/repo --ci-cd --no-solve
```

检查完仓库后会立即创建 issue，但只有当默认分支上不再有未完成的 GitHub Actions 运行时才会启动 `/solve`，因此 AI 工作不会基于仍在变化的默认分支开始，也不会依据即将改变的运行结果进行推理。等待期间每 30 秒轮询一次，超过 `--ci-wait-timeout <分钟>`（默认 60）后放弃等待，使用 `--no-wait-for-ci` 可跳过等待。等待期间，Telegram 回复会单独显示“⏳ 正在等待 CI/CD 完成”状态及仍在运行的工作流；如果运行在等待期间完成，其最新结果会以评论形式发布到 issue 中（[issue #3326](https://github.com/link-assistant/hive-mind/issues/3326)）：

```bash
fix owner/repo --ci-cd
fix owner/repo --ci-cd --ci-wait-timeout 30
fix owner/repo --ci-cd --no-wait-for-ci
```

## 参考资料

- [代码架构原则](https://github.com/link-foundation/code-architecture-principles)
- [贡献指南](./CONTRIBUTING.md)
- [最佳实践](./BEST-PRACTICES.md)

真实的 GitHub Hello World 端到端（E2E）运行会创建议题、拉取请求和测试分支。默认情况下，请保持 `ENABLE_REAL_GITHUB_E2E` 未设置：定时运行和 `workflow_run` 只有在可选仓库变量 `ENABLE_REAL_GITHUB_E2E=true` 启用后才会执行，手动触发仍然可用。默认单元测试重放已捕获的 Agent、Claude 和 Codex 输出，并验证与具体运行绑定的证据。真实运行仍须实际清理测试资源；受保护分支会使运行保持失败。捕获数据的回归测试通过并不代表完整满足 #1483 或已完成跨客户端交付验收。

拉取请求默认运行必要的源码、依赖和捕获证据回归检查。`docker-pr-check` 中的实际 Docker 镜像构建和容器集成需要可选仓库变量 `ENABLE_DOCKER_PR_BUILDS=true`；相应脚本及断言仍予保留。默认分支的 Docker 发布仍在 npm 发布后构建实际发行镜像。可选的 PR 构建只提供额外覆盖，不能替代默认分支的生产发布验证。

拉取请求事件和在实际功能分支上的显式手动触发使用 `pull-request` 源码测试配置。它通过同一个共享测试运行器运行与默认分支相同的完整默认单元测试套件，并带有 `--continue-on-failure`，使一次运行即可列出所有失败的文件。Issue #4025 取代了仅含 13 个文件的 `pr-essential` 子集：其余约 690 个默认测试只在合并后运行，main 在一周内两次变红（运行 41801786544 和 42570340658），原因是拉取请求从未执行过的回归，而遇错即停只显示第一个失败。`pr-essential` 标记保留用于快速本地循环（`node scripts/run-tests.mjs --suite pr-essential`），而不是合并门槛。不会引入 PR 编号输入或检出目标覆盖。GitHub 集成测试及其凭据解析仅在默认分支的 `default` 模式且 `ENABLE_REAL_GITHUB_E2E=true` 时运行。
