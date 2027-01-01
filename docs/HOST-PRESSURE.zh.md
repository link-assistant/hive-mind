# 主机容量与任务恢复

[PR 4469](https://github.com/link-assistant/hive-mind/pull/4469) 的候选操作指南。暂停后进程仍占用内存并可能持有锁。暂停无法阻止其他写入、延长凭据有效期或在虚拟机关闭后保留进程。

## 部署和验证

在运行 Docker 守护进程的物理主机上检查虚拟机映像、日志、状态、数据库、临时目录、工作副本、挂载、卷和配额。虚拟机内的可用空间不足以证明宿主机安全。可使用原生探针或 `hive-manager host-metrics FILE --once`。无法直接读取时，在主机上以安装了 Node 和 Hive Mind 的普通用户运行只读服务，无需 Docker 权限。Linux 使用 systemd 用户会话，macOS 使用已登录的 launchd GUI 域。缺少主机访问或用户会话时应报告监控不完整。

主机私有目录 `~/.config/hive-mind-metrics` 中的 `server.json` 示例。替换为真实存在的路径。默认包含主目录、系统和临时目录，可增加最多 16 个角色。名称中不得包含隐私数据。

```json
{
  "host": "node-a",
  "address": "127.0.0.1",
  "peer": "127.0.0.1",
  "port": 9468,
  "minutes": 10,
  "gpu": false,
  "paths": { "image": "/srv/docker", "logs": "/var/log", "database": "/srv/state" }
}
```

在仅根容器机器人账户可读的单独目录中创建 `client.json`。此例仅用于同一网络命名空间。

```json
{ "host": "node-a", "address": "127.0.0.1", "port": 9468 }
```

两端安装 `ca.crt`、`server.crt` 和 `client.crt`，分别只安装自己的 `server.key` 或 `client.key`，权限 0600。使用独立的签发机构、不同的叶证书和覆盖服务器地址的 IP SAN，离线保管 CA 密钥。TLS 1.3 验证双方证书链与对端指纹，更新时须协调两端。不要将密钥放入任务挂载、环境或映像。

桥接网络、Desktop 和远程守护进程需使用可路由的私有 IPv4 地址。将 peer 设为监听端看到的根容器源地址，防火墙只允许专用路径，拒绝任务网络。共享 NAT 地址不足以标识客户端。无法隔离时不要启用。通过私密配置提供机器人目录路径 `HIVE_MIND_METRICS_CLIENT`。远程模式始终要求新鲜数据。旧快照可设置 `HIVE_MIND_PRESSURE_REQUIRED=1`。容器缺少宿主机数据时阻止启动和恢复。内存探测失败时仍保留本地告警和紧急暂停。

前三条在宿主机执行，可在子命令前加 `--host SSH_ALIAS`。从根容器验证主机标识、角色和独立计数器，并测试重连和拒绝非可信请求。

```sh
hive-manager host-metrics install
hive-manager host-metrics start
hive-manager host-metrics status
hive-manager deploy host-metrics probe
hive-manager deploy host-metrics diagnostics
hive-manager deploy pressure status
```

轮换配置后用 `restart`。保留旧程序和配置。`upgrade` 保存旧服务定义，`rollback` 恢复定义。`stop` 禁用服务。`remove` 也删除服务定义和备份，保留凭据和配置。先验证替代监控源。

## 测量

GET /v1/current 返回当前样本。GET /v1/history 按时间顺序返回内存环形缓冲区。禁止请求体、查询参数和任意文件路径。以下为精简示例。

```json
{
  "version": 1,
  "scope": "host",
  "host": "node-a",
  "sequence": 20,
  "interval": 5000,
  "timestamp": 1800000000000,
  "monotonic": 95004,
  "volumes": [{ "id": "1", "roles": ["image", "logs"], "totalBytes": 460000000000, "usedBytes": 440000000000, "availableBytes": 16000000000, "files": 100000, "freeFiles": 16000 }],
  "gaps": ["gpu"]
}
```

时间戳是 Unix 毫秒，单调时间和间隔单位也是毫秒。进程重启后序号重置。拒绝未来时间和超过 15 秒的样本。每 5 秒采样，保存 5 至 10 分钟。按设备合并相同角色，取更紧的可用容量。APFS 共享池和配额需另行检查。容量单位为字节，另有 inode 计数。CPU 包括核心数、利用率和负载，内存和交换区报告容量。Linux 提供 10 秒 PSI 百分比、块设备和网络累计字节及每秒速率。不要合计父设备和分区。Darwin 通过 sysctl 获取交换区和内存压力等级（1 正常、2 警告、4 严重），通过 netstat 和 iostat 获取接口和传输量。错误和丢包为累计值。可选 NVIDIA 数据包含利用率和显存。缺失值表示未知，零值有效。

单样本上限 32,000 字节，最多 120 条、4 MiB 响应、8 个连接、2 KiB 请求头，握手和套接字限制 3 秒。目标 RSS 128 MiB、空闲低于单核 1%、短时含客户端不超过两核。在 Linux Node 26.15.1 上运行 `node --max-old-space-size=64 experiments/issue-4468-metrics.mjs`，空闲 25 秒占 0.061% CPU，峰值 66,516 KiB。40 次本地请求用时 75 毫秒，CPU 115%，峰值 71,508 KiB。6 个样本共 25,468 字节，最后一个 4,486 字节。

## 策略与恢复

变量前缀为 `HIVE_MIND_PRESSURE_`。1 GB 等于十亿字节。默认 MODE 为 predictive，emergency 仅执行紧急暂停，仍检查准入。EMERGENCY_GB 默认 5，接近耗尽 inode 或即将越界也会暂停。WARN_GB 为 10，RESUME_GB 为 20，自动恢复需超过 20 GB 且稳定 30 秒。MINUTES 默认 10，范围 1 至 60。START_GB 为 3，SQLite 另检查四代数据库加 16 MiB。RAM_GB 为 1，在 1.5 倍预警，2 倍以上才自动恢复。START_RAM_GB 为 0.5。

自动恢复时，扣除启动开销和预计增长后，每个磁盘和内存范围都必须高于恢复阈值。默认设置且用量持平时，磁盘可用空间必须大于 23 GB，可用内存必须大于 2.5 GB。 增长率未知时额外预留一半启动预算。既有层大小仅用于同等条件下排序。测量值十分钟后失效。

剩余分钟数等于阈值以上空间除以每分钟净消耗。16 GB 时每分钟消耗 0.83 GB，约 7.23 分钟到 10 GB。先暂停每分钟写 0.80 GB 的任务，重新测量后再决定是否暂停 0.03 GB 的任务。净变化已含其他写入。若风险仍在，检查其他消费者。不要清理、删除或强制重启。

1. 用 `/limits --detailed` 和 `hive-manager pressure status` 查看预测。`pressure inspect` 读取已保存的数据。`pressure plan` 和 `pressure dry-run` 重新测量且不写入。采样过期、容器替换或回执不符时，`pressure verify` 返回非零状态，请查看 `discrepancies`。`pressure hold [EXECUTION]` 和 `pressure release [EXECUTION]` 分别管理全局或单个任务，紧急保护继续。手动操作使用 `tasks pause EXECUTION`、`tasks unpause EXECUTION`、`tasks stop EXECUTION`。根容器加前缀 `deploy`，远程加 `--host SSH_ALIAS deploy`。从 2.63.3 升级前停止接收新任务，一并备份状态、容器层和 WAL。用 `tasks resume EXECUTION --dry-run` 核实身份。如有冲突，保持锁定并检查 `tasks status EXECUTION`。回滚时隔离新数据，恢复旧版本及配套快照，核对投递、停止和存活进程后再恢复轮询。
2. 核查 Desktop、引擎、启动与中断时间、停止意图、保留状态和工作进程。退出码 255 不能单独证明中断。不得挂载运行中的虚拟机磁盘。离线备份须另行授权。
3. 启动失败时以机器人用户运行 `hive-manager audit-config`。对本人所有的空文件使用 `audit-config empty-gemini inspect config`、`save config` 并保留备份 ID，再次审计。原路径不存在时可用 `restore config BACKUP_UUID`。另支持 antigravity-cli。单独排查格式、链接和权限错误。
4. 用 `tasks list`、`tasks status EXECUTION`、`tasks report` 核对 UUID、容器 ID、启动时间、分支、本地和未推送更改、线程、SQLite、WAL 及远端效果。确认容量后使用 `tasks backup-container CONTAINER --execution UUID --output NEW_DIRECTORY` 备份已停止的容器。单独保存凭据，在隔离副本上验证恢复。
5. 用 `tasks recover-queue --session SESSION` 预览。只有确认未派发并匹配预留记录时才用 `--apply`。不确定时先核对执行历史、Docker、远端和 Telegram 回执。
6. 核实 `pressure plan` 后用 `pressure release`。重新连接存活的工作进程。获准后用 `tasks resume EXECUTION -- solve TARGET ORIGINAL_OPTIONS --working-directory EXISTING_CHECKOUT --resume ORIGINAL_THREAD`。检查父流程、评论、PR、总结和合并。超时后先复查，切勿直接启动容器。分隔符前的 `--supervised` 仅跳过稳定等待和额外恢复门槛。每次只恢复一个，核实新线程活动、历史、凭据、锁、网络、CI、工作副本、聊天和终态编辑。
7. 用 `sqlite-reconcile --dry-run --all` 或指定会话，查看字节、年龄、原因和重试时间。用 `sqlite-reconcile --apply SESSION` 或 `--apply --all --limit 8`。比较共享行、前后状态和私有回执。保留未解决的副本、WAL、基线与映射。退出码或目录消失无法证明合并成功。 未指定上限时，按初始快照每批处理八项。只要所选项中有跳过、隔离、缺失或未验证的副本，应用命令就返回非零退出码。逐一核对删除记录与对应版本的回执。
