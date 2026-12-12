# 服务器运维 (languages: [en](SERVER-OPERATIONS.md) • zh • [hi](SERVER-OPERATIONS.hi.md) • [ru](SERVER-OPERATIONS.ru.md))

## 服务器诊断

将繁忙的 `claude`、`codex`、`gemini`、`qwen` 或 `opencode` PID 关联回启动它的
hive 任务时，优先使用内置进程诊断命令：

```bash
# 显示 agent PID、start-command 会话 ID、GitHub 任务 URL、工作区、匹配原因和可能的孤立 agent。
hive-manager cleanup --processes

# 在同一报告中包含任意 PID。
hive-manager cleanup --pid 62220

# 只停止已完成任务中的孤立 agent。
hive-manager cleanup --kill-orphaned-agents --dry-run
hive-manager cleanup --kill-orphaned-agents --force
```

`hive-manager cleanup` 默认使用 `--docker-isolation=succeeded` 删除已完成的 Docker
任务容器。失败的容器（包括 OOM kill 和已停止的任务）会作为证据保留。摘要会统计这些容器，
并指出 `--docker-isolation=all` 是删除它们的参数。已暂停、正在运行以及为恢复而保留的容器在
任何模式下都会保留。如果无法读取 Docker socket，cleanup 会输出权限错误和提示，而不是报告没有
容器。每次运行都会把 `cleanup-<timestamp>.log` 写入 `~/.hive-mind/logs/`；该目录不可写时，
则写入系统临时目录。

手动兜底：识别消耗资源的进程所属的 Screen 会话。

```bash
TARGETS="62220 65988 63094 66606 1028071 4127023"

# build screen PID -> session name map
declare -A NAME
while read -r id; do spid=${id%%.*}; NAME[$spid]="$id"; done \
  < <(screen -ls | awk '/(Detached|Attached)/{print $1}')

# check each PID's environment for STY and map back to session
for p in $TARGETS; do
  sty=$(tr '\0' '\n' < /proc/$p/environ 2>/dev/null | awk -F= '$1=="STY"{print $2}')
  if [ -n "$sty" ]; then
    spid=${sty%%.*}
    echo "$p  ->  ${NAME[$spid]:-$sty}"
  else
    echo "$p  ->  (no STY; not from screen or env cleared / double-forked)"
  fi
done
```

显示进程详细信息：

```bash
procinfo() {
  local pid=$1
  if [ -z "$pid" ]; then
    echo "Usage: procinfo <pid>"
    return 1
  fi
  if [ ! -d "/proc/$pid" ]; then
    echo "Process $pid not found."
    return 1
  fi

  echo "=== Process $pid ==="
  # Basic process info
  ps -p "$pid" -o user=,uid=,pid=,ppid=,c=,stime=,etime=,tty=,time=,cmd=

  echo
  # Working directory
  echo "CWD: $(readlink -f /proc/$pid/cwd 2>/dev/null)"

  # Executable path
  echo "EXE: $(readlink -f /proc/$pid/exe 2>/dev/null)"

  # Root directory of the process
  echo "ROOT: $(readlink -f /proc/$pid/root 2>/dev/null)"

  # Command line (full, raw)
  echo "CMDLINE:"
  tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null
  echo

  # Environment variables
  echo
  echo "ENVIRONMENT (key=value):"
  tr '\0' '\n' < /proc/$pid/environ 2>/dev/null | head -n 20

  # Open files (first few)
  echo
  echo "OPEN FILES:"
  ls -l /proc/$pid/fd 2>/dev/null | head -n 10

  # Child processes
  echo
  echo "CHILDREN:"
  ps --ppid "$pid" -o pid=,cmd= 2>/dev/null
}
procinfo 62220
```

## 维护

### 进入最新 Screen 会话

```bash
s=$(screen -ls | awk '/Detached/ {print $1; exit}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### 进入最旧 Screen 会话

```bash
s=$(screen -ls | awk '/Detached/ {last=$1} END{print last}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### 管理 Screen 会话的脚本

`hive-manager screens` 管理已完成的 solve 会话。它随 `@link-assistant/hive-mind` 一起发布，因此安装该包后（全局安装、通过 `npx` 或在项目中）即可在 `PATH` 中使用。

它会扫描已分离的 GNU screen 会话，查找已完成且 PR 可合并的 solve 运行（回滚内容同时包含 `process completed` 以及 `PR is mergeable!` 或 `PR merged!`），然后列出、进入或关闭它们。`--list`、`--enter` 和 `--close` 使用**相同的匹配条件**，因此 `--list` 显示的内容正是 `--close` 将要处理的集合——先用 `--list` 排查，再用 `--close` 重新运行。

```bash
# 安全预览——显示所有已完成且可合并的 solve 会话。
hive-manager screens --list

# 关闭最旧的已完成会话。
hive-manager screens --close

# 进入最新的已完成会话。
hive-manager screens --enter --newest

# 关闭所有已完成会话。
hive-manager screens --close --all

# 扫描时输出诊断信息（匹配失败时很有用）。
hive-manager screens --list --verbose
```

`--list` 默认使用 `--all`，因此单独的 `hive-manager screens --list` 会显示所有匹配项。`--enter` 和 `--close` 默认使用 `--oldest`，因为它们会改变状态。可传入 `--oldest`、`--newest` 或 `--all` 覆盖默认值。运行 `hive-manager screens --help` 查看完整选项列表。

### 重启服务器

```bash
sudo reboot
```

这将清除所有悬空的未使用进程和 Screen 会话，从而释放 RAM 并降低 CPU 负载。另外，重启可能会清除所有临时文件，因此如果已重启，下一步可能不需要执行任何操作。

### 清理磁盘空间

```bash
df -h

rm -rf /tmp

df -h
```

这些命令应在 `hive` 用户下执行。如果您不小心以 `root` 用户身份删除了 `/tmp` 目录本身，需要通过以下方式恢复：

```bash
sudo mkdir -p /tmp
sudo chown root:root /tmp
sudo chmod 1777 /tmp
```

### 关闭所有 Screen 会话以释放 RAM

```bash
# close all (Attached or Detached) sessions
screen -ls | awk '/(Detached|Attached)/{print $1}' \
| while read s; do screen -S "$s" -X quit; done

# remove any zombie sockets
screen -wipe

# verify
screen -ls
```

### 显示完整命令参数的 Top

```bash
top -c
```

### 查看完整进程树

```bash
ps -eo pid,ppid,user,args --forest
```

或

```bash
ps axjf
```

### 终止由特定任务派生的所有命令

```bash
pkill -f gh-issue-solver-1773073065743
```

### 终止由 ms-playwright 派生的所有无头浏览器

```bash
pkill -f ms-playwright/chromium_headless_shell-1200
```

此操作可以执行，但不推荐，因为重启服务器效果更好。
