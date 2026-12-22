# Issue #4236 · 销售、转售与筹资（语言：[en](README.md) • zh • [hi](README.hi.md) • [ru](README.ru.md)）

[原始问题及附件](https://github.com/link-assistant/hive-mind/issues/4236) · [实现 PR](https://github.com/link-assistant/hive-mind/pull/4237) · [流程图本地化 PR](https://github.com/link-assistant/hive-mind/pull/4265)

## 证据与时间线

| 日期（UTC） | 事件                                                                                                                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-05  | 问题提交时附有两种尺寸的俄语销售流程图。PR #4237 以草稿形式创建。第一轮求解因为附件没有落地为本地文件而停止。                                                                                                                                      |
| 2026-12-06  | 问题补充了范围，要求处理历来尚未交付的文档要求，排除其他未关闭的问题。附件处理故障已报告给上游。                                                                                                                                                   |
| 2026-12-07  | 上游修复合并。本次调查经 GitHub 认证路径取回原图，检查了位图，并渲染矢量图进行对照。                                                                                                                                                               |
| 2026-12-09  | 维护者[指出](https://github.com/link-assistant/hive-mind/issues/4236#issuecomment-7561449222)英文、中文和印地语页面仍显示俄语 PNG 和 SVG。[PR #4265](https://github.com/link-assistant/hive-mind/pull/4265) 基于原始版式为每种语言生成这两种格式。 |

[问题正文](evidence/issue.json) · [问题评论](evidence/issue-comments.json) · [接手时的 PR 讨论](evidence/pr-start-comments.json) · [流程图反馈](evidence/pr-diagram-feedback.json) · [GitHub 时间线](evidence/timeline.json)

[打开 2,400 × 2,400 PNG 原图](evidence/sales-2400.png) · [打开 1,200 × 1,200 SVG 原图](evidence/sales-1200.svg) · [中文 PNG](../../assets/sales-script/sales-script.zh.png) · [中文 SVG](../../assets/sales-script/sales-script.zh.svg)

![问题中流程图的中文版，从问候开始，以私下发送聊天群邀请结束](../../assets/sales-script/sales-script.zh.png)

两张图描绘了同一段对话。询问对方是否愿意保持联系，了解对方是否为开发者或团队负责人，再询问 GitHub 使用情况，视需要协助建立账号或问题。在该问题上运行 Hive Mind，与对方一起检查 PR。根据反馈修改并再次展示，直到满足对方的预期。如果对方想自行提交任务，就私下发送聊天室邀请。每份译文均涵盖婉拒、缺少输入及 PR 需要返工等分支。

原文件的 SHA-256 摘要可用于检查后续下载的副本。

| 文件 | SHA-256                                                            |
| ---- | ------------------------------------------------------------------ |
| PNG  | `19cc04d3c6d50d6ab66944baa68f3c42646ac621d7894f13b2feacfafad0ab5b` |
| SVG  | `1f6a7b2f30b0d566fc73333060a549f6172d5900f32baacbf42e406cc2dd797a` |

最初的求解故障出在附件流程。系统尚未尝试下载，就把问题正文中的附件记录标记为未解析，导致需要核实原图的工作缺少两份证据。通过认证下载消除了本 PR 的这个障碍。上游实现及其发布另有跟踪记录。[根因](https://github.com/link-assistant/formal-ai/issues/1697) · [已合并的上游补丁](https://github.com/link-assistant/formal-ai/pull/1704) · [上游发布进度](https://github.com/link-assistant/formal-ai/issues/1705)

之前 PR 的提交 `3b4250fc` 还有一项 Linux 原生 Codex 包测试被取消。日志显示，作业达到 20 分钟限时的时候仍在验证已安装的包。该运行早于文档变更和主分支同步。[CI 运行](https://github.com/link-assistant/hive-mind/actions/runs/47550103807) · [日志摘录](evidence/release-47550103807-excerpt.log)

## 流程图本地化

PR #4237 在销售指南中用文字表格翻译了话术，各语言的案例研究则嵌入了同一份俄语附件。因此英文、中文和印地语案例研究的读者看到的是俄语标签。附件作为证据原样保留，当时的检查只验证了译文，没有检查图片语言。[维护者的报告](https://github.com/link-assistant/hive-mind/issues/4236#issuecomment-7561449222)

现在由[流程图库](../../../scripts/sales-script-diagram.lib.mjs)统一保存版式和各语言文字。使用俄语文字时，它生成的 SVG 与附件逐字节一致，因此每种译文都保留原图的几何结构和配色。[渲染脚本](../../../scripts/render-sales-script-diagrams.mjs)写出 SVG，并在无界面 Chrome 中测量每个标签，译文再长也不会溢出方框。随后它使用 DejaVu Sans、Noto Sans SC 和 Noto Sans Devanagari 渲染 2,400 × 2,400 的 PNG。[回归测试](../../../tests/test-sales-script-diagrams.mjs)会在以下情况失败：SVG 过期、非俄语流程图含有西里尔字母、PNG 不是由当前 SVG 渲染，或页面嵌入了其他语言的流程图。

维护者确认默认分支的销售指南没有流程图，并要求在各页面直接显示两种格式。销售指南和案例研究通过相对路径嵌入这两份文件。PNG 在不同浏览器中显示相同的字形。设备有合适的字体时，打开 SVG 即可选中文字。[维护者的后续反馈](https://github.com/link-assistant/hive-mind/pull/4265#issuecomment-7675657465) · [GitHub 图片语法](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#images)

![销售话术流程图中文版（SVG）](../../assets/sales-script/sales-script.zh.svg)

我们也比较了其他做法。GitHub 能根据可翻译的文字渲染 Mermaid 流程图，但它无法还原原图设计，也不提供可分享的 PNG。逐个手工修改 SVG 会偏离原图，而且每次措辞变化都会重犯同样的错误。把文字转成轮廓可以摆脱字体依赖，但 SVG 中的文字将无法选择和搜索。没有相应字体的读者可以查看 PNG。

## 要求、备选方案与验证

| 要求                               | 备选方案与采用的计划                                                                                                                                      | 验证依据                                                                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 用四种语言记录两张销售流程图       | 保留并显示两份原图，并在每份指南用可读表格描述分支。只放原图会使关键信息始终为俄语。另外按原始版式为每种语言生成 PNG 和 SVG，非俄语页面不再出现俄语标签。 | 运行 `node tests/test-sales-script-diagrams.mjs`，并对照两份原图与[销售指南](../../SALES.zh.md)，检查问候、建立账号和问题、PR 反馈及邀请。 |
| 推荐改用自己的品牌并转售           | 撰写可直接讲给客户的分叉、品牌、托管和支持介绍。仓库使用 [Unlicense](https://unlicense.org/)。配套服务的条款由运营者核实。                                | 查看[转售话术](../../SALES.zh.md)，确认说明了可提供的服务及服务方的身份。                                                                  |
| 邀请自愿贡献利润的 10%             | 明确以利润为基数，并明确自愿。说明贡献对上游及分叉的价值，客服和交付承诺应另行商定。固定授权费或付费权益与需求相冲突。                                    | 确认各语言覆盖无利润、选择零贡献，以及优先支持、修复和功能请求。                                                                           |
| 发布主要里程碑看板                 | 使用 Markdown 将译文留在仓库，工程执行关联各自的问题。开始工作后，还可用 GitHub Projects 实时跟踪任务。                                                   | 检查[路线图](../../ROADMAP.zh.md)中 `/architect` 和 GitLab 等里程碑的状态、依赖和验收结果。                                                |
| 准备 Kickstarter 和另一类筹资活动  | Kickstarter 用于有限的里程碑，Open Collective 用于持续维护。具备合格账户时，GitHub Sponsors 可作为另一项定期资助渠道。                                    | 检查[筹资草案](../../CROWDFUNDING.zh.md)的公开文案、行动号召及上线前的准备事项。                                                           |
| 翻译所有新增资料                   | 沿用英语、中文、印地语和俄语版本，从各语言的 README 链接。原始证据按收录时的状态保留。                                                                    | 检查三份指南和本案例的语言切换和本地化链接。                                                                                               |
| 审核全仓库遗留文档工作             | 查阅已关闭问题和关联 PR，与当前文件核对，在本 PR 修复仍可验证的缺口。未关闭的问题只用于定义范围和依赖。                                                   | 检查[历史文档审核](#历史文档审核)、篇幅和语言校验，以及 PR 最终差异。                                                                      |
| 收集证据、研究方案，在同一 PR 实现 | 将 GitHub 快照及原图保存在本目录，同时记录根因、现有工具、备选方案和交付件。                                                                              | 查看本目录、其引用和 [PR #4237](https://github.com/link-assistant/hive-mind/pull/4237)。接手时原问题没有正式子问题。                       |

## 现有工具与实现取舍

- **复用现有演示流程。** 按 README 和 CLI 选项使用 `solve`，必要时使用 `--base-branch`。先让客户检查 PR，再询问是否想自行使用。公开渠道沿用 README 中的 Telegram 联系人。此前失效的公共聊天室链接已经更换。私人邀请应指向运营者实际管理的聊天室。[README](../../../README.zh.md) · [旧链接修复](https://github.com/link-assistant/hive-mind/issues/1381)
- **用现有能力构建 architect。** GitHub 的子问题 API 可存储父子关系，`hive` 与 `solve` 已支持派发任务和指定分支。路线图提出增加规划、依赖顺序、评审标准和结果汇总。可先在 GitHub 用两个任务验证评审状态和父分支目标，再拓展到多层工作流。[GitHub 子问题 API](https://docs.github.com/en/rest/issues/sub-issues) · [Architect 要求](https://github.com/link-assistant/hive-mind/issues/935)
- **通过提供方契约隔离托管差异。** 现有 GitHub 流程使用 `gh`。GitLab 可先用官方 `glab`，以问题到合并请求演示检验身份、权限和分支。遇到 CLI 缺口时比较 `glab api`、直接 REST 请求及类型化的 GitBeaker 客户端。前两者无需新增运行时 SDK。如果大量生命周期操作需要复用类型化绑定，再考虑 GitBeaker。达到功能对等前，应在托管和自建 GitLab 上验证评审和流水线。[GitLab CLI](https://docs.gitlab.com/cli/) · [问题 API](https://docs.gitlab.com/api/issues/) · [合并请求 API](https://docs.gitlab.com/api/merge_requests/) · [GitBeaker](https://github.com/jdalrymple/gitbeaker)
- **让筹资模式匹配交付承诺。** Kickstarter 仅在达标时收款，成功项目的平台费为 5%，支付处理费约为 3%–5%，适合工量可估且交付清晰的项目。Open Collective 支持定期捐助和公开的支出台账。GitHub Sponsors 也支持持续资助，账户及收款有各自要求。发布前应核对成本和活动负责人。[Kickstarter 筹资规则](https://help.kickstarter.com/en-us/articles/16236582-why-is-funding-all-or-nothing) · [Kickstarter 费用](https://help.kickstarter.com/en-us/articles/16236674-what-are-the-fees) · [Open Collective](https://opencollective.com/how-it-works) · [GitHub Sponsors](https://docs.github.com/en/sponsors/getting-started-with-github-sponsors/about-github-sponsors)

## 历史文档审核

接手时分批收集了 4,240 条 GitHub 问题与 PR 记录。2,071 个问题中，1,881 个已关闭，190 个未关闭。有文档标签的问题有 273 个，其中 225 个已关闭。也使用涉及文档、README、指南、销售、翻译、路线图、筹资及其对应词语检索了无标签记录的标题和正文，再将相关合并记录、后续维护决定与当前文件核对。

| 候选项                                                                                                                                                                                                                          | 结论与处理                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#25](https://github.com/link-assistant/hive-mind/issues/25) · 模块化文档                                                                                                                                                       | 根 README 已超过 1,000 行。原校验仅覆盖部分路径且上限为 2,500 行。把服务器运行手册移至有链接的译文，拆分三个较长的调查页面，并对 `docs/` 下每个 Markdown 文件和每份根 README 执行行数限制。七份原始资料以 `.md.txt` 保留，内容逐字节不变。         |
| [#1580](https://github.com/link-assistant/hive-mind/issues/1580) · 四语文档                                                                                                                                                     | [PR #1581](https://github.com/link-assistant/hive-mind/pull/1581) 翻译了当时维护的文档，说明旧案例材料可保留原语言。[PR #4096](https://github.com/link-assistant/hive-mind/pull/4096) 后来增加两份日常使用的运维指南，应与根文档一同纳入语言校验。 |
| [#369](https://github.com/link-assistant/hive-mind/issues/369) · 社区链接                                                                                                                                                       | 旧聊天室链接已通过 [#1381](https://github.com/link-assistant/hive-mind/issues/1381) 修复。沿用目前的公开联系人，并由转售方提供其实际运营聊天室的私人邀请。                                                                                         |
| [#379](https://github.com/link-assistant/hive-mind/issues/379)、[#527](https://github.com/link-assistant/hive-mind/issues/527)、[#1031](https://github.com/link-assistant/hive-mind/issues/1031) · 选项和常见任务               | 已有选项清单、常见任务入口及后续 CLI 选项同步校验。移出的服务器章节保留原有命令。                                                                                                                                                                  |
| [#1049](https://github.com/link-assistant/hive-mind/issues/1049)、[#1920](https://github.com/link-assistant/hive-mind/issues/1920)、[#4093](https://github.com/link-assistant/hive-mind/issues/4093) · 功能、用户流程和并行接纳 | README、本地化愿景及现有并行级别文档已涵盖这些要求。新增销售入口把内容连到实时演示和里程碑看板。                                                                                                                                                   |
| [#1394](https://github.com/link-assistant/hive-mind/issues/1394), [#1411](https://github.com/link-assistant/hive-mind/issues/1411) · Docker 与错误报告                                                                          | 三份 Docker 译文仍将已删除的安装脚本列为生产构建的一部分。记录当前的 Dockerfile、基础镜像和验证脚本。在各份 README 中说明 Hive Mind 的 Sentry 错误报告需要主动开启。当前 CLI 和配置表都可核对这一默认值。                                          |
| [#752](https://github.com/link-assistant/hive-mind/issues/752)、[#1051](https://github.com/link-assistant/hive-mind/issues/1051)、[#1838](https://github.com/link-assistant/hive-mind/issues/1838) · 其他候选                   | 文件夹命名研究由 [PR #778](https://github.com/link-assistant/hive-mind/pull/778) 交付。其余两项由维护者关闭，原因分别是提议已过时、问题提交到了错误的仓库。                                                                                        |

未关闭的工作保留各自的验收标准。路线图引用了 architect、托管提供方及自建试点。遥测保证、Codex 手动操作和 Docker 执行的要求分别由 [#4217](https://github.com/link-assistant/hive-mind/issues/4217)、[#4232](https://github.com/link-assistant/hive-mind/issues/4232) 和 [#4201](https://github.com/link-assistant/hive-mind/issues/4201) 跟踪。译文说明当前支持的行为与已提出的里程碑。
