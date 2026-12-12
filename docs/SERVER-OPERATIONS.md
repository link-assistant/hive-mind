# Server operations (languages: en • [zh](SERVER-OPERATIONS.zh.md) • [hi](SERVER-OPERATIONS.hi.md) • [ru](SERVER-OPERATIONS.ru.md))

## Server diagnostics

Prefer the built-in process diagnostic command when connecting a busy
`claude`, `codex`, `gemini`, `qwen`, or `opencode` PID back to the hive task
that launched it:

```bash
# Show agent PIDs, start-command session IDs, GitHub task URLs, workspaces,
# match reasons, and possible orphaned terminal-session agents.
hive-manager cleanup --processes

# Include an arbitrary PID in the same report.
hive-manager cleanup --pid 62220

# Kill only agents whose matched start-command task is already terminal.
hive-manager cleanup --kill-orphaned-agents --dry-run
hive-manager cleanup --kill-orphaned-agents --force
```

`hive-manager cleanup` removes finished Docker task containers with
`--docker-isolation=succeeded` by default. Failed containers, including OOM kills
and stopped tasks, are kept as evidence. The summary counts them and names
`--docker-isolation=all` as the flag that removes them. Paused, running and
retained-for-resume containers are kept in every mode. If the Docker socket
cannot be read, cleanup prints the permission error and a hint instead of
reporting no containers. Each run writes `cleanup-<timestamp>.log` to
`~/.hive-mind/logs/`, or to the system temporary directory when that directory
is not writable.

Manual fallback: identify screens that are parents of processes that are eating
the resources.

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

Show details about the proccess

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

## Maintenance

### Enter latest screen

```bash
s=$(screen -ls | awk '/Detached/ {print $1; exit}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### Enter oldest screen

```bash
s=$(screen -ls | awk '/Detached/ {last=$1} END{print last}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### Script for managing screens

`hive-manager screens` manages finished solve sessions. It ships with `@link-assistant/hive-mind`, so once the package is
installed (globally, through `npx`, or in a project) it is available on `PATH`.

It scans detached GNU screen sessions, looks for solve runs that are done and
mergeable (scrollback contains both `process completed` and `PR is mergeable!`
or `PR merged!`), and then either lists, enters, or closes them. `--list`,
`--enter`, and `--close` share the **same matching predicate**, so anything
you see under `--list` is guaranteed to be the same set `--close` will act on
— use `--list` first to debug, then rerun with `--close`.

```bash
# Safe preview — show every finished, mergeable solve session.
hive-manager screens --list

# Close the oldest finished session.
hive-manager screens --close

# Attach to the newest finished session.
hive-manager screens --enter --newest

# Close every finished session.
hive-manager screens --close --all

# Print diagnostic output while scanning (useful when matching fails).
hive-manager screens --list --verbose
```

`--list` defaults to `--all` so a bare `hive-manager screens --list` shows every match.
`--enter` and `--close` default to `--oldest` because they are destructive.
Supply `--oldest`, `--newest`, or `--all` to override. Run
`hive-manager screens --help` for the full option list.

### Reboot server.

```bash
sudo reboot
```

That will remove all dangling unused proccesses and screens, which will in turn free the RAM and reduce CPU load. Also reboot may clear all temporary files, so next step can do nothing if reboot was done.

### Cleanup disk space.

```bash
df -h

rm -rf /tmp

df -h
```

These commands should be executed under `hive` user. If you have accidentally removed the `/tmp` folder itself under `root` user, you will need to restore it like this:

```bash
sudo mkdir -p /tmp
sudo chown root:root /tmp
sudo chmod 1777 /tmp
```

### Close all screens to free up RAM

```bash
# close all (Attached or Detached) sessions
screen -ls | awk '/(Detached|Attached)/{print $1}' \
| while read s; do screen -S "$s" -X quit; done

# remove any zombie sockets
screen -wipe

# verify
screen -ls
```

### Top with full arguments of each command

```bash
top -c
```

### See the full tree of processes

```bash
ps -eo pid,ppid,user,args --forest
```

or

```bash
ps axjf
```

### Kill process and its children

```bash
pkill -P 476729
```

### Kill all commands spawned by specific task

```bash
pkill -f gh-issue-solver-1773073065743
```

### Kill all headless browsers spawned by ms-playwright

```bash
pkill -f ms-playwright/chromium_headless_shell-1200
```

That can be done, but not recommended as reboot have better effect.
