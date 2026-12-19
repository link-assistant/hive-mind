# Codex SQLite 存储与恢复

Hive Mind 使用原版 Codex CLI。请持久化根容器的整个 `~/.codex` 卷，包括隐藏目录。限制访问权限，因为任务副本中可能包含历史会话、日志及其他敏感数据。

## 选择存储模式

| 根进程环境变量                             | 行为                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `HIVE_MIND_CODEX_SQLITE_MODE=fork`（默认） | 直连和 Router 任务各自使用可写的数据库副本。本地和 screen 任务在 Codex 作用域内使用独立副本。          |
| `HIVE_MIND_CODEX_SQLITE_MODE=shared`       | 恢复实时共享布局。仅在 SQLite 锁可靠且同一时间只有一个写入者时使用。一个损坏的文件就可能影响所有任务。 |
| `HIVE_MIND_CODEX_SQLITE_DEBUG=1`           | 向操作日志写入文件名、主文件和附属文件大小、校验结果、快照和合并进度。默认关闭，不记录行内容。         |

操作者和 Router sidecar 使用 `~/.codex/.hive-mind-sqlite`。父进程通过 SQLite 在线备份保存每个带版本号的数据库，包括 WAL 中已提交的数据。它保留 `~/.codex/.hive-mind-sqlite-forks/<session>/base` 作为基线，将可写的 `work` 副本交给任务。Docker 容器中的 `CODEX_SQLITE_HOME` 路径不变，该路径只挂载工作副本。凭据、审计输出、rollout 文件和写入锁沿用原有挂载。请为每个活跃或保留的任务预留两份数据库及临时合并空间。写时复制文件系统可共享未修改的页面。

Docker 任务结束后，父进程在恢复任务前执行合并。本地任务在释放作用域时合并。保留的容器保有挂载和基线，便于继续运行。父进程用 `flock` 串行执行维护操作，每个数据库使用单独的事务。任务看到的是启动时的状态及自身变更。其他任务结束并完成合并后，其 SQLite 变更才会出现在新副本中。

## 恢复历史记录

启动时检查线程历史数据库的文件头并运行 SQLite `quick_check`。空文件、孤立的附属文件、无效文件头、SQLite 26 或 11 会触发隔离和警告。遇到锁、权限或 I/O 错误时，准备工作会停止。排除存储故障后再重试。切勿删除正在使用的数据库的 WAL。

1. 手动恢复前，停止所有任务、独立 Codex、Router 和其他写入进程。备份整个 Codex 卷，包括 `sessions`、`archived_sessions`、SQLite 附属文件、隔离目录和保留的副本。使用根容器的常规应用用户及其主目录。
2. 在根容器执行下列命令。检查只报告损坏，不移动数据库。从源码目录运行时使用 `src/codex-state/forks.mjs`。

```bash
maintenance="$(dirname "$(readlink -f "$(command -v hive)")")/codex-state/forks.mjs"
node "$maintenance" check
```

3. 选择一种恢复方式。

   - **根据 rollout 重建。** 执行 `node "$maintenance" repair`。Hive Mind 将损坏的历史文件及其 `-wal`、`-shm` 和 `-journal` 移入私有的 `.quarantine-*` 目录。保留该目录。恢复会话时 Codex 可以依据可用的 JSONL 重新生成历史。**rollout 中缺失的历史可能会丢失。** 其他数据库保持原位。
   - **从可靠备份或完好的任务副本恢复。** 执行 `node "$maintenance" restore /absolute/backup/thread_history_1.sqlite`，文件名中的版本号必须匹配。命令先创建一致性快照，检查完整性、外键和核心历史表，再隔离原有文件并安装已验证的快照。仅使用同一安装环境中可信的来源。旧备份可能缺少最近的工作。
   - **抢救部分数据。** 若 rollout 和备份均不完整，在一次性副本上使用 [SQLite 恢复工具](https://www.sqlite.org/recovery.html)。例如，`sqlite3 copy.sqlite .recover > recovered.sql` 会提取候选 SQL。请离线检查。结果可能包含已删除的记录，也可能把数据放入错误的表。仅将审核过的记录导入另一个兼容数据库，验证后再用恢复命令。Hive Mind 不会自动运行恢复出的 SQL。

4. 再次执行 `node "$maintenance" check` 并恢复受影响的线程。确认对话内容正确后再处理原始备份。

## 恢复已停止任务的副本

合并失败时日志会记录会话 ID，副本会保留。排除故障并停止所有写入者后，使用原目录名运行 `node "$maintenance" merge SESSION_ID`。命令会清理成功合并的副本，因此先备份，并停用仍需该挂载的容器。含隔离文件的目录会保留供检查。两侧需使用相同的原版 Codex 数据库结构。结构不兼容或工作数据库缺失会中止合并。排查升级问题前保留两份数据库及其基线。切勿用运行中的主文件覆盖较新的宿主数据库。

[事件分析](../dev/log/issues/4356/pulls/4377/README.md)介绍了冲突处理、验证和现有限制。
