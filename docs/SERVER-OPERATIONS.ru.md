# Эксплуатация сервера (languages: [en](SERVER-OPERATIONS.md) • [zh](SERVER-OPERATIONS.zh.md) • [hi](SERVER-OPERATIONS.hi.md) • ru)

## Диагностика сервера

Чтобы связать загруженный `claude`, `codex`, `gemini`, `qwen` или `opencode` PID с
запустившей его задачей hive, сначала используйте встроенную диагностику процессов:

```bash
# Показать agent PID, start-command session ID, GitHub task URL, workspace,
# причины совпадения и возможные orphaned agents.
hive-manager cleanup --processes

# Включить произвольный PID в тот же отчёт.
hive-manager cleanup --pid 62220

# Остановить только orphaned agents, чья задача уже завершена.
hive-manager cleanup --kill-orphaned-agents --dry-run
hive-manager cleanup --kill-orphaned-agents --force
```

`hive-manager cleanup` по умолчанию удаляет завершённые контейнеры задач Docker с
`--docker-isolation=succeeded`. Сбойные контейнеры, включая OOM kills и
остановленные задачи, сохраняются как свидетельства. Итоговая сводка подсчитывает
их и называет `--docker-isolation=all` как флаг, который их удаляет.
Приостановленные, работающие и сохранённые для возобновления контейнеры остаются
в любом режиме. Если сокет Docker не удаётся прочитать, cleanup выводит ошибку
доступа и подсказку, а не сообщает об отсутствии контейнеров. Каждый запуск
записывает `cleanup-<timestamp>.log` в `~/.hive-mind/logs/` или во временный
каталог системы, если в тот каталог нельзя писать.

Ручной fallback: определите screen-сессии, являющиеся родительскими для процессов,
потребляющих ресурсы.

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

Показать подробную информацию о процессе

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

## Обслуживание

### Войти в последнюю screen-сессию

```bash
s=$(screen -ls | awk '/Detached/ {print $1; exit}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### Войти в старейшую screen-сессию

```bash
s=$(screen -ls | awk '/Detached/ {last=$1} END{print last}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### Скрипт для управления screen-сессиями

`hive-manager screens` управляет завершёнными solve-сессиями. Команда входит в `@link-assistant/hive-mind`, поэтому после установки пакета (глобально, через `npx` или в проекте) она доступна в `PATH`.

Она просматривает отсоединённые сессии GNU screen, ищет завершённые solve-запуски, PR которых можно слить (в истории есть и `process completed`, и `PR is mergeable!` или `PR merged!`), и выводит их список, входит в них или закрывает их. `--list`, `--enter` и `--close` используют **одно и то же условие отбора**, поэтому всё, что показывает `--list`, — ровно то, с чем будет работать `--close`: сначала проверьте `--list`, затем повторите с `--close`.

```bash
# Безопасный просмотр — все завершённые solve-сессии, PR которых можно слить.
hive-manager screens --list

# Закрыть самую старую завершённую сессию.
hive-manager screens --close

# Войти в самую новую завершённую сессию.
hive-manager screens --enter --newest

# Закрыть все завершённые сессии.
hive-manager screens --close --all

# Выводить диагностику при просмотре (полезно, если отбор не срабатывает).
hive-manager screens --list --verbose
```

`--list` по умолчанию использует `--all`, поэтому `hive-manager screens --list` показывает все совпадения. `--enter` и `--close` по умолчанию используют `--oldest`, так как они меняют состояние. Укажите `--oldest`, `--newest` или `--all`, чтобы переопределить это. Полный список опций — `hive-manager screens --help`.

### Перезагрузить сервер.

```bash
sudo reboot
```

Это удалит все зависшие неиспользуемые процессы и screen-сессии, что освободит ОЗУ и снизит нагрузку на CPU. Перезагрузка также может очистить все временные файлы, поэтому следующий шаг может не дать результата, если перезагрузка уже была выполнена.

### Очистить дисковое пространство.

```bash
df -h

rm -rf /tmp

df -h
```

Эти команды следует выполнять от имени пользователя `hive`. Если вы случайно удалили папку `/tmp` под пользователем `root`, восстановите её следующим образом:

```bash
sudo mkdir -p /tmp
sudo chown root:root /tmp
sudo chmod 1777 /tmp
```

### Закрыть все screen-сессии для освобождения ОЗУ

```bash
# close all (Attached or Detached) sessions
screen -ls | awk '/(Detached|Attached)/{print $1}' \
| while read s; do screen -S "$s" -X quit; done

# remove any zombie sockets
screen -wipe

# verify
screen -ls
```

### Top с полными аргументами каждой команды

```bash
top -c
```

### Показать полное дерево процессов

```bash
ps -eo pid,ppid,user,args --forest
```

или

```bash
ps axjf
```

### Завершить все команды, порождённые конкретной задачей

```bash
pkill -f gh-issue-solver-1773073065743
```

### Завершить все headless-браузеры, порождённые ms-playwright

```bash
pkill -f ms-playwright/chromium_headless_shell-1200
```

Это можно сделать, но не рекомендуется, так как перезагрузка даёт лучший эффект.
