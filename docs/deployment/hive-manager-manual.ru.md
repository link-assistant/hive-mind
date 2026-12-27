# Ручное управление Hive Mind (языки: [en](hive-manager-manual.md) • [zh](hive-manager-manual.zh.md) • [hi](hive-manager-manual.hi.md) • ru)

Если команда запуска `hive-manager` недоступна, выполните команды напрямую. Развёртывание, управление демоном Docker и прокси выполняются на хосте Docker. Для удалённого хоста сначала подключитесь по SSH с обычными настройками или через `ssh -J gateway,edge-bastion deploy@hive.internal`. Примеры используют Bash в Linux. Возьмите пути, образ и имя из профиля развёртывания. Относительные пути отсчитываются от каталога профиля.

<a name="create-and-configure-an-instance"></a>

## Создание и настройка экземпляра

Пример создаёт **новый** обычный экземпляр `hive-mind`. Для существующего каталога состояния пропустите инициализацию. В каталоге могут храниться учётные данные. Ограничьте доступ к нему.

```bash
name=hive-mind
image=konard/hive-mind:latest
state="$HOME/.hive-mind"
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")

(
  set -e
  umask 077
  mkdir -- "$state"
  mkdir -- "$state"/{claude,codex,agents,gh,git,hive,start-command,start-logs}
  printf '{}\n' > "$state/claude.json"
  touch "$state/git/config"
  docker run --rm --pull never --network none --user root --entrypoint bash \
    --mount "type=bind,source=$state,target=/state" "$image_id" -c '
      set -e
      umask 077
      for config in claude/settings.json codex/config.toml; do
        if [ -f "/home/box/.$config" ]; then
          cp -- "/home/box/.$config" "/state/$config"
        fi
      done
      chown -R box:box /state/*
    '
)
```

Повторно используйте список монтирований при настройке и заменах. Загрузка образа эквивалентна `deploy prepare`. Вызов `docker create` с теми же параметрами создаёт остановленный контейнер-кандидат для проверки команды и монтирований.

```bash
state_mounts=(
  --mount "type=bind,source=$state/claude,target=/home/box/.claude"
  --mount "type=bind,source=$state/claude.json,target=/home/box/.claude.json"
  --mount "type=bind,source=$state/codex,target=/home/box/.codex"
  --mount "type=bind,source=$state/agents,target=/home/box/.agents"
  --mount "type=bind,source=$state/gh,target=/home/box/.config/gh"
  --mount "type=bind,source=$state/git,target=/home/box/.config/git"
  --mount "type=bind,source=$state/hive,target=/home/box/.hive-mind"
  --mount "type=bind,source=$state/start-command,target=/home/box/.start-command"
  --mount "type=bind,source=$state/start-logs,target=/tmp/start-command/logs"
  --env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
)
runtime=(--env TELEGRAM_ISOLATION=screen)
docker run -d --pull never --name "$name" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "$image_id" sleep infinity
```

Для DinD используйте `konard/hive-mind-dind:latest` и замените массив `runtime` на `(--privileged --mount "type=volume,source=$name-dind-data,target=/var/lib/docker")`. Чтобы обычный экземпляр имел доступ к демону хоста, задайте `runtime=(--group-add "$(stat -c '%g' /var/run/docker.sock)" --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock)`. Для передачи образа хоста в DinD подключите сокет только для чтения в `/var/run/host-docker.sock`, добавьте группу сокета и укажите образ развёртывания в `DIND_HOST_PASSTHROUGH_IMAGES` и `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG`. Права и хранение описаны в [руководстве Docker](../DOCKER.ru.md).

<a name="sign-in-on-the-host-or-in-the-container"></a>

## Вход на хосте или в контейнере

Запускайте команды внутри экземпляра, чтобы учётные данные хранились отдельно. Оставьте команду открытой, пока завершаете вход в браузере. Claude получает код из браузера через stdin. Коды Codex и GitHub вводятся в браузере.

```bash
docker exec -i --user box "$name" claude auth login
docker exec -i --user box "$name" codex login --device-auth
docker exec -i --user box "$name" env GH_BROWSER=true gh-setup-git-identity --web --skip-ssh-key
```

Используйте `claude auth status`, `codex login status` и `gh auth status --hostname github.com` с тем же префиксом `docker exec`. Для пользователя хоста запускайте команды провайдера напрямую. При удалённом входе `ssh -T hive-production 'docker exec -i --user box hive-mind claude auth login'` сохраняет stdin для Claude. Если провайдеру нужен терминал, откройте `docker exec -it --user box "$name" bash` или добавьте `ssh -t` при подключении. Если помощник настройки Git недоступен, выполните `gh auth login --hostname github.com --git-protocol https --scopes repo,workflow,user,read:org,gist --web`, затем `gh auth setup-git` и установите `git config --global user.name` и `user.email` для выбранной подписи коммитов. Введите показанный код на [странице активации GitHub](https://github.com/login/device).

Если вход Codex по коду устройства недоступен, перенаправьте обратный вызов для входа в браузере через обычный SSH-хост либо войдите локально и скопируйте кэш в закрытый каталог Codex целевого пользователя. При описанных монтированиях храните кэш в `$state/codex` с правом чтения для `box`. [Варианты входа Codex](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

Для переноса существующих именованных профилей Claude см. `claude-profiles --help`. Если нужны SSH-ключи GitHub, запустите `gh-setup-git-identity` напрямую.

<a name="start-the-bot-update-or-roll-back"></a>

## Запуск, обновление и откат бота

Поместите токен и настройки бота в закрытый файл `telegram.env`. Для существующей конфигурации LINO замените массив `bot` на `(--mount "type=bind,source=$PWD/telegram-manager.lino,target=/home/box/telegram-manager.lino,readonly" --env HIVE_MIND_CONFIGURATION_FILE=/home/box/telegram-manager.lino)`. Предоставьте доступ на чтение пользователю `box`. См. [настройку Telegram](../CONFIGURATION.ru.md).

```bash
bot=(--env-file "$PWD/telegram.env")
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
docker run --rm --pull never --network none --user box --entrypoint bash "$image_id" -ec '
  source_path=$(dirname "$(readlink -f "$(command -v hive)")")
  node "$source_path/verify-agent-runtime.mjs"
'
docker run --rm --pull never --network none --user box "${state_mounts[@]}" \
  "${bot[@]}" --entrypoint hive-telegram-bot "$image_id" --dry-run
docker create --pull never --name "$name.candidate" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "${bot[@]}" "$image_id" hive-telegram-bot
```

Продолжайте после двух успешных проверок и при отсутствии другого развёртывания. Проверьте точные ID через `docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}'`. Если прежнего контейнера `.previous` нет, остановите старый экземпляр, переименуйте его в `$name.previous`, затем переименуйте кандидата в `$name` и запустите.

```bash
docker stop "$name" &&
  docker rename "$name" "$name.previous" &&
  docker rename "$name.candidate" "$name" &&
  docker start "$name"
docker inspect --format '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}' "$name"
docker logs --tail 60 "$name"
```

Повторите инспекцию, чтобы подтвердить готовность. Для отмены замены остановите активный контейнер, переименуйте его в свободное имя, верните исходное имя контейнеру `$name.previous` и запустите его. После прерывания могут остаться остановленные `.candidate` и `.previous` без активного имени. Верните `.previous` и запустите его либо завершите развёртывание проверенным кандидатом. В установке из менеджера последний рабочий контейнер может называться `$name.rollback`. Подтвердите ID перед переименованием. Все замены используют один каталог состояния. Перед удалением остановленного контейнера для отката проверьте его ID и убедитесь, что он больше не нужен.

| Операция                                                  | Команда                                                                                                                                                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Состояние и журналы                                       | `docker inspect --format '{{.State.Status}}' "$name"` и `docker logs --follow --tail 60 "$name"`                                                                                                                                       |
| Запуск, остановка или перезапуск                          | `docker start "$name"`, `docker stop "$name"` или `docker restart "$name"`                                                                                                                                                             |
| Удаление остановленного экземпляра с сохранением привязок | `docker container rm "$name"`                                                                                                                                                                                                          |
| Выполнение от пользователя экземпляра                     | `docker exec -i --user box "$name" COMMAND ARG`                                                                                                                                                                                        |
| Проверка диска и среды выполнения                         | `df -h "$state"`, `docker version`, `docker system df -v` и `docker exec --user box "$name" hive --version`                                                                                                                            |
| Состояние или запуск демона Docker                        | `systemctl status docker.service` или `sudo systemctl start docker.service`                                                                                                                                                            |
| Перезагрузка хоста systemd                                | `sudo systemctl reboot`                                                                                                                                                                                                                |
| Compose или Helm                                          | `docker compose -f compose.yaml --env-file telegram.env up -d` или `helm upgrade --install hive-mind CHART -f values.yaml`. Значения приведены в [руководстве по чарту](../../README.ru.md#helm-installation-kubernetes-experimental). |

<a name="back-up-restore-and-diagnose"></a>

## Резервное копирование, восстановление и диагностика

Остановите экземпляр для согласованной копии всего состояния в привязанных каталогах. Сохраните том DinD и пользовательские монтирования отдельно. Держите закрытый архив вне каталога состояния и распаковывайте только доверенный архив в новый каталог. При переносе между системами с разными пользователями сохраните владельцев.

```bash
archive="$PWD/hive-mind-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
(umask 077; set -o noclobber; tar -czf - -C "$state" . > "$archive")
tar -tzf "$archive" >/dev/null

restore="$HOME/.hive-mind-restored"
(umask 077; mkdir -- "$restore" && tar -xzf "$archive" -C "$restore")
```

На хосте используйте `docker stats --no-stream "$name"`, `docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}' "$name"`, `journalctl -u docker.service --since '1 hour ago' -n 80` и `journalctl -k --since '1 hour ago' -n 80`. Для инцидента ограничьте журнал временем начала и завершения задачи. Для предыдущей загрузки проверьте `journalctl --list-boots` и выберите нужную через `-b`. В контейнере проверьте `/sys/fs/cgroup/memory.events`, `cpu.stat`, `pids.current` и доступные метрики давления. Команды `docker exec --user box "$name" ps -eLo pid,tid,stat,wchan:32,comm` и `docker exec --user box "$name" df -h /dev/shm` показывают потоки и разделяемую память. Для выбранного PID дважды снимите `/proc/PID/io` и `/proc/PID/syscall` в контейнере и сравните счётчики. При наличии iproute2 и прав `ss -xnp` показывает очереди подключённых потоковых сокетов Unix в пространстве имён процесса.

Проверьте live restore через `docker info --format '{{.LiveRestoreEnabled}}'`. На хосте systemd от root сохраните закрытую копию `/etc/docker/daemon.json`, если файл есть. Добавьте `"live-restore": true` в рабочую копию, сохранив прочие параметры. Если файла нет, начните с пустого объекта JSON. Проверьте `dockerd --config-file CANDIDATE --validate`, установите по исходному пути и выполните `systemctl reload docker.service`. Убедитесь, что `docker info --format '{{.LiveRestoreEnabled}}'` возвращает `true`. При ошибке восстановите копию или удалите созданный файл и снова перечитайте конфигурацию. [Docker live restore](https://docs.docker.com/engine/daemon/live-restore/)

<a name="maintenance-and-task-operations"></a>

## Обслуживание и операции с задачами

Запускайте штатные программы пакета на хосте или используйте префикс `docker exec -i --user box "$name"` для выполнения в образе. Для интерактивного подключения к Screen добавьте `-t`.

| Команда менеджера                                                                                                                                                | Прямой вызов                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cleanup`                                                                                                                                                        | `hive-cleanup --dry-run`                                                                                                                                                                                 |
| `configure-claude`                                                                                                                                               | `configure-claude --verify`                                                                                                                                                                              |
| `screens`                                                                                                                                                        | `hive-screens --list`                                                                                                                                                                                    |
| `models`                                                                                                                                                         | `hive-models --tool codex --json`                                                                                                                                                                        |
| `close-linked-issues`                                                                                                                                            | `close-linked-issues --help`                                                                                                                                                                             |
| `tasks list`, `status`, `attach`, `resume`, `resume-all`, `stop`, `terminate`, `pause`, `unpause`, `alias`, `rename`, `cleanup-dry-run`, `cleanup`, `upload-log` | Запустите установленную программу start-command `'$'` с нужным флагом. Примеры — `'$' --status UUID`, `'$' --attach UUID --read-only` и `'$' --cleanup-dry-run`. Список аргументов выводит `'$' --help`. |

Для `tasks backup-container` и `tasks cleanup-backed-up` выберите завершившуюся задачу с ненулевым кодом выхода. Сверьте метки Docker с ID выполнения и сеансом из `'$' --status UUID --output-format json`. Для старых контейнеров без меток сверьте точные ID, сеанс и код выхода с текущей записью или сохранённой попыткой. Резервируйте тома и привязки отдельно от корневой файловой системы.

Работу неудачной задачи нужно сохранить даже при `HIVE_MIND_KEEP_TASK_CONTAINER=never`. Менеджер запускает Git в одноразовом контейнере без сети на базе закрытого экспорта. Для каждой найденной рабочей копии он создаёт пронумерованный пакет Git. Ссылка `refs/hive-mind/backup/CONTAINER_ID` указывает на коммит с незавершённой работой. Его родители сохраняют исходный локальный HEAD и дерево индекса. Для чистой копии сохраняется HEAD без нового коммита. Менеджер проверяет пакет в пустом репозитории. Отсутствие рабочей копии, прерванная запись и ошибка проверки блокируют удаление. Старые экспорты доступны для чтения, но для очистки понадобится новая проверенная копия. Храните закрытый каталог на постоянном томе и отдельно копируйте точки монтирования. Режим `--reported` также создаёт проверенную копию в текущем каталоге перед удалением.

Если скрипта нет в PATH хоста, используйте CLI в контейнере развёртывания. Замените ROOT_CONTAINER именем контейнера, а UUID идентификатором сеанса или запуска. Аудит читает только последние фрагменты журналов. Отсутствие журнала или подтверждения доставки оставляет результат неопределённым.

```bash
docker exec ROOT_CONTAINER hive-manager tasks health --audit
docker exec ROOT_CONTAINER hive-manager tasks lifecycle UUID
```

В отчёте найдите UUID сеанса и выполнения команды в `receipts.recent[].launches` или `receipts.preview[].launches`. Для каждого запроса показано до шести запусков. Сопоставьте их с `rows[].history[]`, чтобы узнать длительность этапов, результат очистки и исходную ошибку в `prior`, если она предшествовала тайм-ауту запуска. После перезапуска `/queue` исключает предыдущие попытки и запросы, ожидающие повтора, из числа неудачных запросов.

Проверьте `probes.pending` и `probes.failures`, чтобы найти зависшие проверки и до 32 недавних сбоев по операциям и сеансам. Возраст записей вычисляется на момент просмотра. Аудит читает до 512 КиБ на попытку и на каждый из восьми журналов бота. Если `audit.coverage.incomplete` равно `true`, сохраните остальные журналы и проверьте журнал событий и активные задачи перед повтором. Строка команды в журнале сама по себе не подтверждает её запуск или успех.

```bash
task=FAILED_TASK_CONTAINER
backup="$PWD/failed-task-backup"
format='{{.Id}} {{.Name}} {{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}'
(
  set -eo pipefail
  umask 077
  mkdir -- "$backup"
  docker inspect --format "$format" "$task" > "$backup/identity"
  read -r id container status code rest < "$backup/identity"
  [ "$status" = exited ] && [ "$code" -ne 0 ] || exit 1
  docker export "$id" | gzip -n > "$backup/filesystem.tar.gz"
  tar -tzf "$backup/filesystem.tar.gz" >/dev/null
  (cd "$backup" && sha256sum identity filesystem.tar.gz > SHA256SUMS)
)
```

Получится плоский экспорт файловой системы. Сохраните данные монтирований и журналы отдельно. Для проверенной копии слоя остановленного контейнера вместе с записями выполнения и журналами используйте [сохранение сбойной задачи](hive-manager.ru.md#failed-task-preservation).

Перед удалением проверьте архив и идентификацию. Выполните `(cd "$backup" && sha256sum -c SHA256SUMS)` и `docker inspect --format "$format" EXACT_DOCKER_ID | diff - "$backup/identity"`. Только после успеха обеих проверок удалите проверенный остановленный контейнер через `docker container rm EXACT_DOCKER_ID`.

Эти модули работают без программы запуска Bash. В рабочей копии задайте `source_path="$PWD/src"`. При глобальной установке в Linux задайте `source_path=$(dirname "$(readlink -f "$(command -v hive)")")`. Для запуска внутри Docker определите путь в контейнере. Используйте аргументы из [руководства менеджера](hive-manager.ru.md#maintenance-and-diagnostics), включая проверку и применение. `--import` загружает тот же фильтр учётных данных для терминала.

```bash
node --import "$source_path/hive-manager/lib/terminal.mjs" "$source_path/hive-manager/audit-config.mjs" --help
```

| Команда менеджера                                          | Модуль в `$source_path/hive-manager`                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `audit-config`                                             | `audit-config.mjs`                                                             |
| `tasks report` и параметры инцидентов, сбора и группировки | `task/report.mjs`                                                              |
| `tasks check-browser`, `check-uploads`                     | `task/check-browser.mjs`, `task/check-uploads.mjs`                             |
| `tasks recover-failed`, `recover-queue`, `repair-records`  | `task/recover-failed.mjs`, `task/recover-queue.mjs`, `task/repair-records.mjs` |
| `archive-session`, `archive-sessions`, `archive-publish`   | `archive/session.mjs`, `archive/sessions.mjs`, `archive/publish.mjs`           |
| `archive-overview`                                         | `archive/overview.mjs`                                                         |
| `proxy-test`, `proxy-pcap`                                 | `proxy/test.mjs`, `proxy/pcap.mjs`                                             |

<a name="telegram-mtproto-proxy"></a>

## Прокси Telegram MTProto

Используйте порт и каталог состояния развёртывания. Пример использует классический MTProto. У существующего прокси сохраните секрет из 32 шестнадцатеричных цифр. Для инициализации запустите `(umask 077; openssl rand -hex 16 > "$proxy_state/secret")` в новом каталоге или скопируйте одобренный секрет с правами `0600`.

```bash
port=443
proxy="$name-mtproxy-$port"
proxy_state="$state/mtproxy-$port"
proxy_image=mtproxy/mtproxy:latest
(umask 077; mkdir -p -- "$proxy_state")
# Initialize or import the secret before starting the proxy.
docker pull "$proxy_image"
docker run -d --name "$proxy" --restart unless-stopped --ulimit nofile=524288:524288 \
  --env WORKERS=4 --publish "$port:443" \
  --mount "type=bind,source=$proxy_state,target=/data" "$proxy_image"
```

Запустите существующий прокси через `docker start "$proxy"`. Для обновления загрузите образ, остановите и переименуйте старый контейнер, затем повторите `docker run`. Сохраните старый контейнер до успешных проверок нового. Остановите и удалите контейнер с сохранением секрета через `docker stop "$proxy"` и `docker rm "$proxy"`. Проверьте состояние и политику перезапуска через `docker inspect --format '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$proxy"`, узнайте порт через `docker port "$proxy" 443/tcp` и прочитайте журналы через `docker logs --tail 100 "$proxy"`.

- **Проверка или подключение**. На хосте Docker выполните `docker inspect --format '{{.State.Pid}} {{.NetworkSettings.SandboxKey}}' "$proxy"`. Убедитесь, что песочница и `/proc/PID/ns/net` указывают на одно пространство имён. При наличии прав выполните `nsenter --net="$sandbox" -- nc -z -w 5 149.154.161.144 8888` и повторите для `149.154.161.184 8888` и `91.105.192.110 443`. Отсутствие доступа считайте недоступностью проверки. В клиентской сети выполните `nc -z -w 5 proxy.example.org "$port"`, затем проверьте передачу текста, документов и фото из авторизованного сеанса Telegram.
- **Захват**. Выполните `(umask 077; sudo timeout --preserve-status --signal=INT --kill-after=5 15 tcpdump -p -n -i any -s 96 -c 10000 -w - tcp port "$port" > proxy.pcap)`. По возможности ограничьте захват одним клиентом через `and host CLIENT_IP`.
- **Снимок и сравнение**. В закрытой записи сохраните ID образа, состояние, политику перезапуска и ulimit из `docker inspect`, число воркеров, порт из `docker port` и `sha256sum "$proxy_state/secret"`. Сравните снимки через `diff -u OLD NEW`. При чтении числа воркеров из Docker выбирайте только переменную `WORKERS`.
- **Ограничение MSS**. Для IPv4 под systemd используйте unit типа oneshot, привязанный к `docker.service`. В направлениях `ORIGINAL` и `REPLY` проверяйте правила через `iptables -w -t mangle -C FORWARD -p tcp --tcp-flags SYN,RST SYN -m conntrack --ctstate DNAT --ctorigdstport "$port" --ctdir DIRECTION -j TCPMSS --set-mss 1200`. Если правила нет, замените `-C` на `-I`. Установите `RemainAfterExit=yes` и удаляйте точные правила через `-D` при остановке. Перед включением проверьте существующее управление межсетевым экраном. [iptables TCPMSS](https://www.man7.org/linux/man-pages/man8/iptables-extensions.8.html)
- **Закрытая ссылка подключения**. Подставьте публичное имя DNS вместо `proxy.example.org` и выполните `printf 'tg://proxy?server=proxy.example.org&port=%s&secret=dd%s\n' "$port" "$(< "$proxy_state/secret")"` в закрытом терминале.
