# Поддержка Docker для Hive Mind (languages: [en](DOCKER.md) • [zh](DOCKER.zh.md) • [hi](DOCKER.hi.md) • ru)

Этот документ объясняет, как запускать Hive Mind в Docker-контейнерах.

Для изолированных задач Claude переменная `CLAUDE_CONFIG_DIR` определяет исходный каталог `projects/` и `sessions/` на хосте; по умолчанию используется `~/.claude`. Эти два каталога монтируются в приватный `/home/box/.claude` задачи. Настройки оператора не монтируются. Отсутствующее выбранное хранилище блокирует запуск, даже если существует стандартное; подготовка отклоняет ссылки и небезопасные пути. Режим Router не получает историю поставщика. Выбор отдельного каталога учётных данных остаётся независимым. Полная история и миграция аутентификации по умолчанию ещё не реализованы. Подробности: [английская документация](DOCKER.md#what-a---isolation-docker-task-receives-issue-2190).

## Быстрый старт

### Вариант 1: Использование готового образа из Docker Hub (рекомендуется)

Для развёртывания и установки из пакета или отдельным файлом см. [Hive Mind Manager](./deployment/hive-manager.ru.md). Выполните инструкции провайдеров в своём браузере. Прямые команды приведены в [руководстве по ручному развёртыванию и входу](./deployment/hive-manager-manual.ru.md).

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex

hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

Чтобы запустить `hive-telegram-bot --isolation docker` в обычном образе, запустите Docker на хосте и добавьте `-v /var/run/docker.sock:/var/run/docker.sock` при запуске контейнера бота. Пользователю, от имени которого работает бот, нужен доступ к сокету. Выполните `docker version` от имени этого пользователя внутри контейнера и убедитесь, что в выводе есть раздел Server. Для вложенного демона используйте образ `konard/hive-mind-dind` со штатной точкой входа и передайте `hive-telegram-bot --isolation docker` как команду контейнера.

Для изолированных задач также нужны данные автора Git. При ручном развёртывании создайте отдельный каталог Git на хосте Docker и задайте `user.name` и `user.email` в его файле `config`. Предоставьте пользователю `box` право записи в каталог. При создании или пересоздании контейнера бота используйте следующие параметры.

```bash
--mount type=bind,source=/root/.hive-mind/git,target=/home/box/.config/git
--env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
```

Скопируйте ранее сохранённый `gitconfig` в этот каталог и используйте его при повторном развёртывании. `hive-manager` использует ту же структуру каталогов. Каждая задача получает собственную копию, если среде запуска доступен читаемый файл `~/.gitconfig`, задан отдельный файл конфигурации Git или Docker не может примонтировать каталог Git в XDG. Изменения в копии остаются внутри задачи. Храните учётные данные бота и данные инструментов в каталогах, примонтированных с хоста, или в томах Docker, чтобы демон мог подключить те же данные к контейнерам задач.

### Вариант 2: Локальная сборка

```bash
# Build the production image
docker build -t hive-mind:local .

# Run the image
docker run -it hive-mind:local
```

Обычный, DinD и Coolify Dockerfile принимают переопределения `--build-arg` для базового образа Box (`HIVE_MIND_BOX_IMAGE`), сборщика Rust (`HIVE_MIND_RUST_BUILDER_IMAGE`) и версий Claude, Codex, Gemini, Qwen, OpenCode, Agent и start-command (`CLAUDE_CODE_VERSION`, `CODEX_CLI_VERSION`, `GEMINI_CLI_VERSION`, `QWEN_CODE_VERSION`, `OPENCODE_VERSION`, `AGENT_CLI_VERSION`, `START_COMMAND_VERSION`). Обычная сборка и сборка Coolify также принимают `HIVE_MIND_DOCKER_CLI_IMAGE`. Образы запускают штатный выпуск `@openai/codex`, закреплённый через `CODEX_CLI_VERSION`. Собственный адаптер Codex от Hive Mind собирается и устанавливается только с `--build-arg HIVE_MIND_BUILD_CUSTOM_CODEX=true` ([issue #4248](./case-studies/issue-4248/README.md)). Адаптер хранилища Gemini по-прежнему рассчитан на точную upstream-версию из своего нативного рецепта сборки, поэтому обновите и проверьте этот адаптер, прежде чем менять `GEMINI_CLI_VERSION`.

### Вариант 3: Docker-in-Docker образ

Используйте `konard/hive-mind-dind:latest`, когда агенту нужно запускать Docker, Docker Compose или Testcontainers внутри контейнера Hive Mind.

```bash
# Pull the Docker-in-Docker image
docker pull konard/hive-mind-dind:latest

# Default runtime: privileged container starts an inner dockerd
docker run --rm --privileged -it konard/hive-mind-dind:latest bash

# Inside the container, verify nested Docker
docker info
docker run hello-world
```

Образ по умолчанию запускает внутренний Docker daemon с `DIND_STORAGE_DRIVER=fuse-overlayfs`. Это драйвер с **копированием при записи (copy-on-write)**, поэтому многогигабайтные образы Hive Mind занимают на диске примерно свой реальный размер один раз — в отличие от `vfs`, который копирует каждый слой целиком и раздувал занятое место до многократного размера образа, переполняя диск ошибкой `failed to register layer: no space left on device` ([issue #1914](https://github.com/link-assistant/hive-mind/issues/1914)). `fuse-overlayfs` также работает overlay-on-overlay (совместимость, ради которой изначально выбрали `vfs`), бинарник `fuse-overlayfs` уже включён в образ, а Hive Mind запускает DinD-контейнер с `--privileged`, поэтому `/dev/fuse` доступен. Переопределения:

- `-e DIND_STORAGE_DRIVER=overlay2` — быстрее на хостах с поддержкой nested overlay mounts, но может не работать на overlay-backed хостах;
- `-e DIND_STORAGE_DRIVER=vfs` — только как крайний запасной вариант совместимости; занимает многократно больше диска, и именно эта конфигурация вызвала issue #1914.

> **Контейнер уже работает на старом образе с `vfs`?** Добавьте `-e DIND_STORAGE_DRIVER=fuse-overlayfs` в `docker run` контейнера бота и пересоздайте его — пересборка образа не нужна.

На общих хостах лучше использовать Sysbox runtime, если он доступен:

```bash
docker run --rm --runtime=sysbox-runc -it konard/hive-mind-dind:latest bash
```

DinD-образ публикуется отдельно от `konard/hive-mind:latest`, поэтому пользователи без необходимости во вложенном Docker могут продолжать использовать существующий образ с меньшими привилегиями.

### Вариант 4: постоянный сервис Formal AI

Все runtime-образы Hive Mind включают закреплённую версию обёртки `formal-ai`. Отдельный `Dockerfile.formal-ai` наследуется от корневого Telegram-образа `konard/hive-mind-dind` и запускает:

```bash
formal-ai serve --agent-mode --host 0.0.0.0 --port 8080
```

Файл Compose в репозитории описывает полную топологию:

```bash
docker compose build
docker compose up -d formal-ai
docker compose run --rm hive-mind-solver \
  https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
```

Сервис и его Docker-сеть имеют имя `link-assistant-formal-ai`, а именованный том `formal-ai-memory` сохраняет `/home/box/.formal-ai` между перезапусками. Solver получает:

```text
HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080
```

Hive Mind передаёт endpoint каждой задаче `--isolation docker`. Для Compose-имени `link-assistant-formal-ai` корневой контейнер разрешает адрес во внешней сети непосредственно перед запуском и передаёт вложенной задаче маршрутизируемый IP. Нестандартные внешние имена остаются без изменений, сохраняя DNS, virtual-host routing и проверку HTTPS-сертификата. В нестандартных nested-Docker-развёртываниях подключите сервис и корневой контейнер к общей маршрутизируемой сети. `start-command` 0.31.0 умеет выбирать сеть при запуске ([start#154](https://github.com/link-foundation/start/issues/154)), но `docker run --network` _заменяет_ сеть по умолчанию и отрезал бы задачу от GitHub, поэтому Hive Mind подключает вложенные task-контейнеры через `docker network connect` уже после их создания (см. следующий раздел); необычные сетевые политики всё ещё могут требовать адреса, доступного из вложенных task-контейнеров.

Пример ручного развёртывания:

```bash
docker network create link-assistant-formal-ai
docker volume create formal-ai-memory
docker build -f Dockerfile.formal-ai -t hive-mind-formal-ai:local .
docker run -d --privileged --restart unless-stopped \
  --name formal-ai --network link-assistant-formal-ai \
  --network-alias link-assistant-formal-ai \
  -v formal-ai-memory:/home/box/.formal-ai \
  hive-mind-formal-ai:local
docker run --rm --network link-assistant-formal-ai \
  -e HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080 \
  konard/hive-mind:latest \
  solve ISSUE_URL --tool agent --model formal-ai
```

#### Контейнер Formal AI по требованию (режим бота по умолчанию)

Compose-сервис выше держит Formal AI запущенным постоянно. Хосту бота, который лишь
изредка обслуживает `--model formal-ai`, это не нужно, поэтому Hive Mind управляет
контейнером сам: первая задача Formal AI запускает его, последняя завершившаяся —
останавливает.

```text
task-контейнер ──docker network connect──▶ hive-mind-formal-ai (internal)
                                              └── контейнер hive-mind-formal-ai
                                                    └── том hive-mind-formal-ai-memory
```

- Контейнер работает под именем `hive-mind-formal-ai` во внутренней сети с тем же
  именем и с алиасом `link-assistant-formal-ai`. `--internal` означает, что у сети
  нет выхода наружу, и ни один порт не публикуется, поэтому модель доступна только
  подключённым task-контейнерам и больше никому.
- Каждая задача держит аренду (lease), ключом которой служит её session id (он же
  имя контейнера). Аренды пересчитываются по данным Docker при каждой сверке,
  поэтому упавшая задача не может удерживать контейнер вечно, а ещё создаваемая
  задача сохраняет аренду в течение часового окна запуска.
- Task-контейнеры подключаются через `docker network connect` в том же критическом
  участке, который запускает контейнер Formal AI, и получают его адрес (а не
  DNS-алиас) в `HIVE_MIND_FORMAL_AI_BASE_URL`.
- Если контейнер не удаётся запустить или подключение не удалось, задача
  останавливается, а не продолжается на другой модели
  ([issue #2146](https://github.com/link-assistant/hive-mind/issues/2146)).
- Память хранится в томе `hive-mind-formal-ai-memory`, который никогда не удаляется:
  ни при остановке контейнера, ни при смене образа.
- Перед каждым запуском одноразовый контейнер от имени `box` (1001:1001)
  проверяет, может ли он писать в том памяти. Только если не может, том
  получает `chown -R` (от root) обратно на `box`, а в лог бота пишется
  `[formal-ai] memory volume was owned by <uid:gid>; fixed`. Исправный том не
  перезаписывается chown ([issue #3583](https://github.com/link-assistant/hive-mind/issues/3583)).
- Когда `/health` отвечает, читаются первые строки stdout сайдкара. Запись
  `logging_failure` превращается в предупреждение в логе бота и в solve-логе
  каждой задачи этого сайдкара.
- Перед удалением контейнера сайдкара `docker logs --timestamps` сохраняется в
  `formal-ai-sidecar-<время запуска>.log` в каталоге логов бота
  (`HIVE_MIND_LOG_DIR`, по умолчанию `~/.hive-mind/logs`). Хранятся последние
  `HIVE_MIND_FORMAL_AI_SIDECAR_LOG_KEEP` файлов (по умолчанию 50; `0` отключает).

Пока аренд нет, образ обновляется: выполняется `pull` тега
`HIVE_MIND_FORMAL_AI_UPDATE_TAG` и сравнение digest-ов. Новый digest принимается
только через контракт обновления постоянной памяти Formal AI
([formal-ai#982](https://github.com/link-assistant/formal-ai/issues/982)): preflight
`memory upgrade-status`, затем `memory migrate` с побайтовой резервной копией и
квитанцией, затем запуск нового образа, чей `/health` обязан подтвердить
совместимость памяти. Любая ошибка после миграции восстанавливает резервную копию,
указанную в квитанции, и сохраняет прежний образ. Установленные агентные CLI и
служебные утилиты (`claude-profiles`, `gh-setup-git-identity`, `gh-pull-all`,
`gh-load-issue`, `gh-load-pull-request`, `gh-upload-log`) обновляются при том же
условии простоя. Переменные окружения для обоих механизмов описаны в
[Configuration](CONFIGURATION.ru.md).

#### Проброс образов с хоста (избегаем повторной загрузки многогигабайтных образов)

Когда бот работает с `--isolation docker` внутри release DinD-образа, каждая задача
запускается как _вложенный_ `docker run konard/hive-mind-dind:<release-tag> …`.
Release-образы записывают `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` из опубликованного
`HIVE_MIND_VERSION`, поэтому даже родительский контейнер, запущенный как
`konard/hive-mind-dind:latest`, использует тот же неизменяемый release-tag для
дочерних контейнеров. Этот вложенный `docker run` обращается к **внутреннему**
dockerd, чьё хранилище образов изначально **пусто** (деплой очищает
`/var/lib/docker` перед `docker commit`). Тогда Docker сообщает
`Unable to find image '…' locally` и загружает свежую копию — а образы Hive Mind
весят несколько гигабайт, поэтому первая изолированная задача может потратить
очень много времени (или исчерпать диск), повторно скачивая образ, который **уже
есть на хосте**. См.
[issue #1914](https://github.com/link-assistant/hive-mind/issues/1914) и
[#1879](https://github.com/link-assistant/hive-mind/issues/1879).

Базовый образ (`ghcr.io/link-foundation/box-dind`) может автоматически заполнять внутренний daemon
с хоста — **проброс образов с хоста (host-image passthrough)** — но только если
сокет Docker хоста смонтирован (bind-mount) в контейнер. **Без монтирования сокета
проброс является тихой no-op-операцией**, и внутренний daemon остаётся пустым.
Смонтируйте сокет и задайте список разрешённых образов:

```bash
docker run -dit --privileged --name hive-mind --restart unless-stopped \
  # ... ваши обычные монтирования учётных данных ...
  -v /var/run/docker.sock:/var/run/host-docker.sock:ro \
  -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind" \
  konard/hive-mind-dind:latest bash -l -c 'bash /home/box/start-bot.sh'
```

Проброс управляется следующими переменными окружения (их учитывает `box-dind`):

| Переменная                         | По умолчанию                | Назначение                                                                                    |
| ---------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------- |
| `DIND_HOST_PASSTHROUGH`            | `public`                    | `off`, `public` (копировать только образы с digest из публичного реестра) или `all`.          |
| `DIND_HOST_DOCKER_SOCK`            | `/var/run/host-docker.sock` | Куда смонтирован сокет хоста внутри контейнера. Hive Mind читает ту же переменную.            |
| `DIND_HOST_PASSTHROUGH_IMAGES`     | _(пусто = любой)_           | Список разрешённых имён образов через пробел, напр. `konard/hive-mind konard/hive-mind-dind`. |
| `DIND_HOST_PASSTHROUGH_REGISTRIES` | _(пусто)_                   | Необязательный список разрешённых реестров для режима `public`.                               |

В режиме `public` по умолчанию копируются только образы с digest из публичного
реестра, поэтому копия на хосте должна быть загруженным/отправленным образом
(образ, собранный только локально через `docker build` и не имеющий `RepoDigest`,
будет пропущен — сначала отправьте его в реестр или используйте `all`).

Для release-деплоев убедитесь, что на хосте есть и точный дочерний tag до запуска
финального контейнера. Одного `:latest` уже недостаточно, потому что release-образ
пинит `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG`:

```bash
TAG="$(docker image inspect konard/hive-mind-dind:latest \
  --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | sed -n 's/^HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG=//p' \
  | tail -1)"
docker pull "konard/hive-mind-dind:${TAG:-latest}"
```

`hive-manager deploy` делает это автоматически для `--variant dind` с
`--docker-socket`: он пинит задачи на release-tag, если этот tag указывает на тот же
образ, что и деплой, скачивает его во время `prepare`/`apply` и передаёт полную
ссылку и как `HIVE_MIND_DOCKER_ISOLATION_IMAGE`, и как allowlist
`DIND_HOST_PASSTHROUGH_IMAGES`. См. [hive-manager](./deployment/hive-manager.ru.md) и
[issue #4144](https://github.com/link-assistant/hive-mind/issues/4144).

**Предстартовая проверка (preflight).** Когда включён `--isolation docker`, бот при
запуске опрашивает внутренний daemon и логирует результат, чтобы ошибка конфигурации
проявилась сразу, а не как неожиданная загрузка посреди задачи:

- ✅ образ уже присутствует → изолированные задачи переиспользуют его (без загрузки);
- ⚠️ сокет **не** смонтирован → подсказывает добавить монтирование сокета + список разрешённых образов;
- ⚠️ сокет смонтирован, но образ всё ещё отсутствует → подсказывает проверить режим проброса/список/digest;
- ⚠️ внутренний daemon на storage-драйвере `vfs` → подсказывает переключиться на `fuse-overlayfs` (причина переполнения диска в issue #1914);
- ⚠️ мало свободного места на data root Docker, а образ всё ещё отсутствует → предупреждает, что предстоящая загрузка может исчерпать диск.

Запустите бота с `--verbose` (или `TELEGRAM_BOT_VERBOSE=true`), чтобы видеть низкоуровневые
трассировки `docker image inspect`.

**Хранение task-контейнеров.** Когда Docker-изолированная задача достигает
терминального состояния, Hive Mind удаляет task-контейнер после успешного запуска,
чтобы освободить его writable layer, сохраняя при этом host-side лог start-command.
Неудачные запуски по умолчанию остаются для расследования, а Telegram-сообщение о
завершении включает команды для проверки и очистки. Политику можно переопределить
через `HIVE_MIND_KEEP_TASK_CONTAINER=always|on-failure|never` (по умолчанию:
`on-failure`).

#### Ограничения ресурсов Docker-задач

Для Docker-задач, запущенных из Telegram, по умолчанию установлен лимит памяти 25% от RAM хоста.
Лимиты CPU и диска необязательны; лимит памяти можно изменить при необходимости:

```bash
hive-telegram-bot --isolation docker \
  --container-cpu 50% \
  --container-memory 2GiB \
  --container-disk 20GB
```

Соответствующие переменные окружения: `TELEGRAM_CONTAINER_CPU`,
`TELEGRAM_CONTAINER_MEMORY` и `TELEGRAM_CONTAINER_DISK`. Значение CPU может быть
фиксированным числом ядер, например `1.5`, или процентом логических CPU хоста.
Для памяти и диска принимаются десятичные единицы (`MB`, `GB`, `TB`), двоичные
единицы (`MiB`, `GiB`, `TiB`) или проценты. Процент памяти отсчитывается от общего
объёма ОЗУ хоста, а процент диска — от доступного места файловой системы на момент
запуска задачи.

Ограничения не подставляются автоматически: если настройка отсутствует, сохраняется
прежнее поведение без ограничений. Docker применяет ограничения CPU и ОЗУ, пока задача
удерживается стартовым шлюзом, до запуска команды задачи. Квоты хранилища Docker не
переносимы между драйверами, поэтому Hive Mind проверяет ограничение диска по writable
layer контейнера при каждом цикле монитора сессии (по умолчанию каждые 30 секунд). При
превышении контейнер останавливается, а сообщение о завершении указывает измеренный объём
и заданный лимит. В Docker daemon должны быть делегированы соответствующие cgroup-
контроллеры CPU и памяти; если Docker не может применить запрошенное ограничение ядра,
Hive Mind оставляет стартовый шлюз закрытым, по возможности удаляет или останавливает
контейнер и сообщает об ошибке запуска, вместо того чтобы незаметно запустить задачу
без ограничений.

**CPU-штраф (issue #2801).** Docker-задача, которая долго загружает все свои CPU,
ограничивается, а когда нагрузка спадает, ограничение снимается. По умолчанию это
включено для `--isolation docker`. «Свои CPU» — это CPU Docker-хоста
(`docker info` NCPU, перечитывается каждые 5 минут) или лимит `--container-cpu`,
если он меньше.

1. Если средняя загрузка не ниже 95% от этих CPU в течение 15 минут, монитор
   сессий выполняет `docker update --cpus 2`.
2. Когда средняя загрузка 15 минут держится ниже 65% от ограничения (1,3 ядра
   для 2 CPU, то есть 32,5% + 32,5% от общей мощности), ограничение снимается. Восстанавливается
   `--container-cpu` или число CPU хоста.
3. Затем наблюдение начинается заново: ещё 15 минут на всех CPU снова
   приводят к ограничению.

Настройки: `--container-cpu-penalty-cpus` (2), `--container-cpu-penalty-trigger`
(95%), `--container-cpu-penalty-trigger-window` (15m),
`--container-cpu-penalty-release` (65%), `--container-cpu-penalty-release-window`
(15m). Им соответствуют переменные окружения `TELEGRAM_CONTAINER_CPU_PENALTY_*`.
Отключение: `--no-container-cpu-penalty`. Состояние штрафа переживает перезапуск
бота. В итоговом сообщении задачи, которая была ограничена, есть раздел
`🐢 CPU penalty`.

**Ручной запасной вариант.** Чтобы немедленно заполнить уже запущенный контейнер (или
когда вы не можете изменить деплой), скопируйте образ с хоста во внутренний daemon:

```bash
IMAGE="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE || true)"
TAG="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG || true)"
node scripts/preload-dind-isolation-image.mjs \
  --container hive-mind --image "${IMAGE:-konard/hive-mind-dind:${TAG:-latest}}"
```

Скрипт передаёт `docker save … | docker exec -i <container> docker load` потоком, так что
tarball никогда не пишется на диск, и ничего не делает, если внутренний daemon уже имеет
образ. После появления образа нативный Docker-бэкенд start-command переиспользует его
автоматически (политика загрузки Docker по умолчанию «missing» — загружает только при
отсутствии образа, поэтому повторной загрузки не происходит).

### Вариант 4: Режим разработки (в стиле Gitpod)

Для целей разработки устаревший `Dockerfile` предоставляет Gitpod-совместимую среду:

```bash
# Build the development image
docker build -t hive-mind-dev .

# Run with credential mounts
docker run --rm -it \
    -v ~/.config/gh:/home/box/.persisted-configs/gh:ro \
    -v ~/.local/share/claude-profiles:/home/box/.persisted-configs/claude:ro \
    -v ~/.config/claude-code:/home/box/.persisted-configs/claude-code:ro \
    -v "$(pwd)/output:/home/box/output" \
    hive-mind-dev
```

## Аутентификация

Запустите экземпляр перед входом. Каждая команда использует постоянное хранилище этого экземпляра. Откройте показанный URL в браузере. Вставьте код авторизации Claude в команду, а коды остальных провайдеров введите в браузере.

```bash
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

Для входа по SSH, с профилем или без менеджера см. [руководство по входу](./deployment/hive-manager.ru.md#headless-sign-in) и [команды для ручного входа](./deployment/hive-manager-manual.ru.md#sign-in-on-the-host-or-in-the-container).

## Изоляция через роутер (экспериментально)

Монтируя учётные данные в контейнер, вы отдаёте агенту внутри сами учётные данные. `--use-router` — альтернатива: подписка остаётся в единственном sidecar `hive-mind-router` во внутренней сети Docker, а контейнер каждой задачи получает лишь краткоживущий токен, выданный именно ей, и собственный журнал запросов.

```bash
solve https://github.com/owner/repo/issues/42 --isolation docker --use-router
```

Без флага не меняется ничего. Об архитектуре, настройке и границах экспериментального состояния см. [Изоляция через роутер](./ROUTER.ru.md), а о чтении получившегося журнала аудита — [Сбор журналов](./COLLECTING-LOGS.ru.md).

## Состояние Playwright MCP в Docker

Сборка образа теперь регистрирует Playwright MCP и для Claude, и для Codex:

- `claude mcp add playwright -s user -- ...`
- `codex mcp add playwright -- ...`

CI workflow также собирает Docker-образ и проверяет, что:

- `playwright --version` работает как CLI fallback;
- `npx --no-install @playwright/mcp --help` работает без повторной установки MCP package;
- `claude mcp list` сообщает Playwright server как connected/enabled, а не pending или unavailable;
- `codex mcp list` сообщает Playwright server как connected/enabled, а не pending или unavailable.

Если в запущенном контейнере `codex mcp list` всё ещё показывает `No MCP servers configured yet`, наиболее вероятная причина — смонтированная с хоста директория `/home/box/.codex`. В этом образе `HOME=/home/box`, поэтому mount `/home/box/.codex` заменяет встроенную в образ Codex config, включая заранее настроенные MCP entries.

Это означает:

- опубликованный образ может быть корректным;
- runtime container всё равно может показывать Codex как unconfigured;
- отличие вызвано persisted host state, который переопределяет defaults контейнера.

Чтобы быстро проверить это, сравните два случая:

```bash
# Fresh container without host-mounted Codex state
docker run --rm -it konard/hive-mind:latest bash -lc 'codex mcp list'

# Container with persisted Codex state from host
docker run --rm -it \
  -v /root/.hive-mind/codex:/home/box/.codex \
  konard/hive-mind:latest \
  bash -lc 'codex mcp list'
```

Если первая команда показывает `playwright`, а вторая нет, источник расхождения — смонтированная с хоста директория Codex.

## Предварительные требования

1. **Docker:** Установите Docker Desktop или Docker Engine (версия 20.10 или выше)
2. **Интернет-соединение:** Требуется для загрузки образов и аутентификации

## Структура директорий

```
.
├── Dockerfile                    # Рабочий образ на основе ghcr.io/link-foundation/box
├── Dockerfile.dind               # Образ Docker-in-Docker на основе ghcr.io/link-foundation/box-dind
├── experiments/
│   └── solve-dockerize/
│       └── Dockerfile            # Архивный образ, совместимый с Gitpod
├── scripts/
│   └── verify-docker-image.sh    # Скрипт проверки образа Docker
└── docs/
    └── DOCKER.ru.md              # Этот файл
```

## Расширенное использование

### Запуск с постоянным хранилищем

Чтобы сохранять аутентификацию и работу между перезапусками контейнера, монтируйте реальные каталоги каждого инструмента вместо общего тома `/home/box`. В наших Docker-образах `HOME=/home/box`, поэтому Codex хранит конфигурацию и rollouts в `/home/box/.codex`, а общие учётные данные, SQLite и данные аудита — в `/home/box/.hive-mind` ([issue #4248](./case-studies/issue-4248/README.md)). Сохраняйте оба каталога вместе.

```bash
# Host directories used by the current local Docker workflow
mkdir -p /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents/skills /root/.hive-mind/gh
touch -a /root/.hive-mind/claude.json

# Run with persistent mounts
docker run -dit --user box --name hive-mind --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/agents:/home/box/.agents \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Fix ownership after the container starts
BOX_UID=$(docker exec hive-mind id -u box)
chown -R $BOX_UID:$BOX_UID /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents /root/.hive-mind/gh
chown $BOX_UID:$BOX_UID /root/.hive-mind/claude.json
```

Два примонтированных каталога Codex хранят файлы, на которые мы полагаемся:

- `/home/box/.hive-mind/codex-auth/auth.json` (общие учётные данные; `/home/box/.codex/auth.json` — ссылка на этот файл, поэтому если сохранять только `/home/box/.codex`, вход теряется при пересоздании контейнера)
- `/home/box/.hive-mind/codex-sqlite/` (`CODEX_SQLITE_HOME`, общий для корневого процесса, задач и sidecar Router)
- `/home/box/.hive-mind/codex-audit/<session>/` (результаты аудита каждой задачи)
- `/home/box/.codex/config.toml`
- `/home/box/.codex/sessions/`, `archived_sessions/`, `thread-writer-locks/` и `rollout-migrations/`
- `/home/box/.codex/hive-mind/repositories/<owner>/<repo>/` (рабочее состояние возможностей в scope репозитория, пересоздаётся перед каждой задачей)

Необязательный `/home/box/.agents` хранит пользовательские Agent Skills самого долгоживущего контейнера. Задачи `--isolation docker` эти каталоги целиком **не** получают: с [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190) в контейнер задачи монтируются только учётные данные и выбранные каталоги сессий. Для Claude это файл `~/.claude/.credentials.json` и каталоги `~/.claude/projects`, `~/.claude/sessions`; для Codex — каталоги `~/.hive-mind/codex-auth/`, `~/.hive-mind/codex-sqlite/`, `~/.hive-mind/codex-audit/<session>/` и `~/.codex/{sessions,archived_sessions,thread-writer-locks,rollout-migrations}/`. Плагины, marketplace, навыки, MCP-серверы и настройки берутся из образа и не переживают контейнер. Перед `codex exec` Hive Mind читает issue, все комментарии и инструкции репозитория, определяет явно требуемые плагины и Agent Skills и устанавливает выбранный провайдер в `.codex/hive-mind/repositories/<owner>/<repo>`. Для каждой задачи этот scope пересоздаётся с пустым состоянием плагинов и навыков, удалённая синхронизация плагинов отключается, а host cache и глобальные навыки не копируются. Файлы навыков не разворачиваются и не коммитятся в target repository.

**Общий каталог учётных данных Codex.** Codex монтирует весь каталог `~/.hive-mind/codex-auth`, а не отдельный файл, поэтому атомарную замену учётных данных любой задачей, корневым процессом или sidecar Router видят все они; записывающие процессы берут штатные блокировки `auth.lock` и `auth.json.lock` ([issue #4248](./case-studies/issue-4248/README.md)). Claude по-прежнему использует файловое bind-монтирование, которое после атомарной замены файла на хосте сохраняет старый inode; это ограничение описано в [исследовании случая issue #3785](./case-studies/issue-3785/README.md).

Корневой Telegram bot и каждый запуск `solve`/`hive` проверяют известные глобальные источники конфигурации Claude/Codex до проверки подключения инструментов. Исправление включено по умолчанию. `--no-agent-config-auto-repair` или `HIVE_MIND_AGENT_CONFIG_AUTO_REPAIR=0` отключают только исправление: оставшиеся нарушения или ошибки исправления блокируют выполнение. Dry-run и подготовка команды состояние не исправляют. Штатные файлы Codex сверяются с каталогом, который эта версия CLI создаёт в изолированном каталоге без учётных данных. Изменённый, неполный или содержащий ссылки штатный набор блокирует запуск. Задачи Gemini, явно выбравшие нативный адаптер хранилища Hive Mind, используют отдельно проверенную версию адаптера. Собственный адаптер Codex есть только в образах, собранных с `HIVE_MIND_BUILD_CUSTOM_CODEX=true`. Обычные задачи используют upstream CLI, которые обновляются независимо.

Образы устанавливают актуальные стабильные версии агентных CLI при сборке выпуска и по умолчанию разрешают обновления Hive Mind. Чтобы сохранить версии из выбранного образа, задайте `HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE=0`. Чтобы исключить отдельные CLI, используйте `HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE`. Параметр `--no-tool-update` пропускает обновление при запуске отдельной задачи. Команда `hive-manager deploy update` загружает выбранный образ задач и пересоздаёт бота. См. [инструкции по сборке и развёртыванию](./DOCKER.md#updating-task-images-and-their-clis).

Исправление TOML сохраняет значения остальных настроек, нормализует форматирование и удаляет комментарии. Чистая конфигурация остаётся без изменений.

Аудит также отклоняет известные глобальные файлы инструкций, правила, устаревшие промпты и манифесты хуков. Файлы инструкций и манифесты хуков нужно явно удалить или поместить в карантин; встроенные глобальные хуки/инструкции и неразрешённые регистрации профилей/агентов Codex исправляются автоматически. Чистые профили и остальные настройки модели, разрешений и параллелизма сохраняются.

Если в catalog нет провайдера, preflight до запуска AI harness сообщает точную capability. Выполните `codex plugin list --available --json` в родительском контейнере для проверки или обновления marketplace. Для каждой задачи preflight проверяет полный видимый модели каталог через `codex debug prompt-input`, даже если optional capabilities не объявлены. Допускаются только scoped core skills, явно требуемые repository skills и навыки выбранных scoped plugins; неожиданный навык, недоверенный путь или недоступный/неразбираемый probe в поддерживаемой версии CLI останавливает выполнение. Verbose log показывает имя, provider, version и нормализованный путь каждого принятого навыка.

Если persisted `/home/box/.codex/config.toml` пришёл из старого образа, в нём может не быть Playwright MCP registration, добавленной в новых образах. После запуска контейнера выполните заново:

```bash
codex mcp add playwright -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080
```

Hive Mind также пытается выполнить этот default registration repair во время runtime, когда `codex mcp list` не содержит Playwright row и `@playwright/mcp` установлен. Он не перезаписывает существующую Playwright row в состоянии pending, disabled или с custom settings; такие состояния требуют прямой отладки MCP startup path.

### Запуск в фоновом режиме

```bash
# Start a detached container with persistent auth mounts
docker run -dit --user box --name hive-worker --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Execute commands in the running container
docker exec -it hive-worker bash

# Inside the container, run your commands
codex exec --model gpt-5.4-mini "hi"
solve https://github.com/owner/repo/issues/123
```

### Использование с Docker Compose

Создайте `docker-compose.yml`:

```yaml
version: '3.8'
services:
  hive-mind:
    image: konard/hive-mind:latest
    volumes:
      - box-home:/home/box
    stdin_open: true
    tty: true

volumes:
  box-home:
```

Затем запустите:

```bash
docker-compose run --rm hive-mind
```

## Устранение неполадок

### Проблемы со входом

Проверьте состояние входа в выбранном экземпляре и при необходимости повторите соответствующую команду.

```bash
hive-manager deploy auth github status
hive-manager deploy auth claude status
hive-manager deploy auth codex status
```

### Проблемы с Docker

```bash
# Check Docker status on host
docker info

# Pull the latest image
docker pull konard/hive-mind:latest

# Rebuild from source
docker build -t hive-mind:local .
```

### Проблемы со сборкой

Если при локальной сборке образа возникают проблемы:

1. Убедитесь, что у вас достаточно дискового пространства (не менее 20 ГБ свободного)
2. Проверьте интернет-соединение
3. Попробуйте собрать с более подробным выводом:
   ```bash
   docker build -t hive-mind:local --progress=plain .
   ```

## Конфигурация CI/CD для публикации на Docker Hub

Если вы поддерживаете форк или хотите опубликовать в свой аккаунт Docker Hub, выполните следующие шаги для настройки GitHub Actions:

### Шаг 1: Создайте аккаунт Docker Hub

1. Перейдите на [hub.docker.com](https://hub.docker.com)
2. Зарегистрируйтесь или войдите в аккаунт
3. Запомните ваше имя пользователя Docker Hub (например, `konard`)

### Шаг 2: Создайте токен доступа Docker Hub

1. Войдите на [hub.docker.com](https://hub.docker.com)
2. Нажмите на ваше имя пользователя в правом верхнем углу
3. Выберите **Account Settings** → **Security**
4. Нажмите **New Access Token**
5. Введите описание (например, «GitHub Actions - Hive Mind»)
6. Установите права **Read, Write, Delete** (требуется для публикации)
7. Нажмите **Generate**
8. **ВАЖНО:** Скопируйте токен немедленно — вы больше не сможете его увидеть!
   - Пример формата: `dckr_pat_1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p`

### Шаг 3: Добавьте секреты в репозиторий GitHub

1. Перейдите в ваш репозиторий GitHub (например, `https://github.com/konard/hive-mind`)
2. Нажмите **Settings** → **Secrets and variables** → **Actions**
3. Нажмите **New repository secret**
4. Добавьте следующие два секрета:

   **Секрет 1: DOCKERHUB_USERNAME**
   - Name: `DOCKERHUB_USERNAME`
   - Value: Ваше имя пользователя Docker Hub (например, `konard`)
   - Нажмите **Add secret**

   **Секрет 2: DOCKERHUB_TOKEN**
   - Name: `DOCKERHUB_TOKEN`
   - Value: Токен доступа, созданный на шаге 2
   - Нажмите **Add secret**

### Шаг 4: Обновите название Docker-образа

При использовании форка обновите название образа в `.github/workflows/docker-publish.yml`:

```yaml
env:
  REGISTRY: docker.io
  IMAGE_NAME: YOUR_DOCKERHUB_USERNAME/hive-mind # Change this to your username
```

### Шаг 5: Проверьте конфигурацию

1. Отправьте изменения в ветку `main`
2. Перейдите во вкладку **Actions** в вашем репозитории GitHub
3. Найдите рабочий процесс «Docker Build and Publish»
4. Проверьте, что он завершается успешно
5. Убедитесь, что образ появился на [hub.docker.com/r/YOUR_USERNAME/hive-mind](https://hub.docker.com/r/konard/hive-mind)

### Как это работает

- **При Pull Requests:** Рабочий процесс тестирует сборку Docker-образа без публикации
- **В ветке Main:** Рабочий процесс собирает и публикует на Docker Hub с тегом `latest`
- **На тегах версий:** Рабочий процесс публикует с семантическими тегами версий (например, `v0.37.0`, `0.37`, `0`)

### Устранение неполадок CI/CD

**Сборка завершается с ошибкой аутентификации:**

- Проверьте, что `DOCKERHUB_USERNAME` точно совпадает с вашим именем пользователя Docker Hub
- Пересоздайте `DOCKERHUB_TOKEN` и обновите секрет

**Образ опубликован, но не удаётся загрузить:**

- Убедитесь, что репозиторий на Docker Hub публичный (или вы аутентифицированы)
- Проверьте [hub.docker.com](https://hub.docker.com) → Your repositories → hive-mind → Settings → Make Public

**Сборка успешна, но образ не появляется:**

- Проверьте, что вы отправляете в ветку `main` (pull requests только тестируют, не публикуют)
- Убедитесь, что рабочий процесс запустился во вкладке Actions
- Проверьте, не превышены ли ограничения скорости Docker Hub

## Заметки по безопасности

- Каждый контейнер поддерживает собственную изолированную аутентификацию
- Учётные данные не передаются между контейнерами
- Учётные данные не хранятся в самом Docker-образе
- Аутентификация происходит внутри контейнера после его запуска
- Каждый аккаунт GitHub/Claude может иметь собственный экземпляр контейнера
- Токены доступа Docker Hub должны храниться только как секреты GitHub, никогда не фиксироваться в репозитории
