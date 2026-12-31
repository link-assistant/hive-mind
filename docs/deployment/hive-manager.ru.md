# Менеджер Hive Mind (языки: [en](hive-manager.md) • [zh](hive-manager.zh.md) • [hi](hive-manager.hi.md) • ru)

[Руководство по миграции Control Center](control-center/README.md)

`hive-manager` работает на хосте, через SSH с машины разработчика и внутри образов Hive Mind. Поставляется в `@link-assistant/hive-mind`. Для использования без установки пакета скачайте скрипт или передайте его в Bash.

```bash
npm install -g @link-assistant/hive-mind
hive-manager --help

curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash
curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --help
```

Для интерактивных команд, перенаправления ввода и повторного запуска сохраните файл и вызовите Bash. Вместо `main` укажите тег релиза или SHA коммита. Для подготовки и базового `deploy backup` достаточно Bash и утилит Linux. Для операций Docker нужны локальный Docker Engine и доступ к нему. Обслуживание на хосте требует Node.js и Hive Mind или npm. [Фиксация версий](#pinning-the-cli-host-package-and-image)

<a name="javascript-library"></a>

## Библиотека JavaScript

Установите `@link-assistant/hive-mind` и импортируйте публичную точку входа `@link-assistant/hive-mind/hive-manager` из Node.js 24.15.0 или новее. Пакет содержит объявления TypeScript. Импорт не исполняет команды, не пишет файлы и не выводит данные.

```js
import { HiveManagerError, previewTaskRecordRepair } from '@link-assistant/hive-mind/hive-manager';

try {
  const preview = await previewTaskRecordRepair({
    uuids: ['40950000-1111-4000-8000-000000000001'],
  });
  console.log(preview.outcomes);
} catch (error) {
  if (!(error instanceof HiveManagerError)) throw error;
  console.error(error.code, error.message);
}
```

| Функция                                         | Данные и результат                                                                                                                                                                         | Команда CLI                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| `inspectTasks(tasks, { limit })`                | Считает задачи по состояниям и сводит недавние сбои из записей start-command.                                                                                                              | `tasks report [--limit NUMBER]`  |
| `groupTaskFailures(tasks, { limit })`           | Группирует сбои по бэкенду, типу и коду выхода. Обе функции отчётов возвращают 25 результатов по умолчанию и принимают предел от 1 до 1 000.                                               | `tasks report --group`           |
| `inspectTaskWindow(tasks, { uuid, attempt })`   | Возвращает `startedAt` и `finishedAt` в UTC. Для текущей попытки время окончания равно `null`.                                                                                             | `tasks report --window UUID`     |
| `collectTaskEvidence(tasks, { uuid, attempt })` | Даёт ограниченную сводку журнала попытки. В обеих функциях выбора без `attempt` используется последняя попытка.                                                                            | `tasks report --collect UUID`    |
| `previewTaskRecordRepair({ uuids, appFolder })` | Читает хранилище start-command и запущенные снимки Docker. Для совпавшего UUID возвращает `eligible` с именем контейнера либо `ambiguous`. Без подходящего снимка результата для UUID нет. | `tasks repair-records [UUID...]` |

Передайте массив `executions` из JSON-списка start-command или снимка. `collectTaskEvidence` читает `logPath` выбранной записи. Используйте доверенные записи хоста задач. Для предварительной проверки ремонта нужны start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 или 1.2.2 (`$`) и Docker по `PATH`. `appFolder` по умолчанию использует `START_APP_FOLDER` или `~/.start-command`. Пустой или отсутствующий массив `uuids` означает все записи.

Свойство `HiveManagerError.code` обрабатывает неверный выбор (`INVALID_INPUT`, `TASK_NOT_FOUND`, `ATTEMPT_NOT_FOUND`, `TASK_WINDOW_UNAVAILABLE`), зависимости ремонта и ошибки чтения (`START_COMMAND_UNAVAILABLE`, `TASK_RECORDS_UNAVAILABLE`, `DOCKER_INSPECTION_FAILED`). Неоднозначность видна при предварительной проверке. Только `tasks repair-records --apply` после перепроверки принимает снимок и подключает наблюдатель. Профили, расписания, маршруты инцидентов и секреты остаются у оператора. Применение, принятие и публикация используют действующие флаги CLI.

<a name="first-deployment"></a>

## Первое развёртывание

Подготовьте постоянные данные и запустите контейнер настройки. Выполняйте вход для каждого провайдера отдельно с доступом к терминалу.

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

Для одной настройки на хосте Docker запустите `curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --setup apply`. Перед входом установите пакет через npm или Bun либо сохраните Bash-скрипт, чтобы команда могла читать ответ со stdin.

Для Telegram создайте закрытый файл окружения с `TELEGRAM_BOT_TOKEN`, разрешениями и настройками или подключите существующий закрытый LINO через `--bot-config`. Файл Docker принимает буквальные строки `KEY=value`. Формат LINO описан в [настройках бота Telegram](../CONFIGURATION.ru.md). Подключённый файл должен читаться пользователем `box` в образе и оставаться закрытым на хосте.

```bash
hive-manager deploy --env-file ./telegram.env --dry-run apply
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

По умолчанию очередью управляет Telegram. Флаг `--use-orchestrator` запускает локальный вспомогательный контейнер, а `HIVE_MIND_MASTER=orchestrator` делает API основным процессом. См. [управление очередью](../ORCHESTRATOR.ru.md).

Чтобы запустить клиент упоминаний X под наблюдением вместе с Telegram, см. [экспериментальный бот X](../X-BOT.ru.md).

Выберите `--variant dind` для отдельного демона Docker. Используются привилегированный контейнер и том `<name>-dind-data` для вложенного Docker. Обычная установка использует изоляцию Screen. Для демона хоста выберите `--docker-socket /var/run/docker.sock`. Сокет хоста даёт экземпляру управление демоном. DinD может передавать через него образ хоста, сохраняя вложенный демон. [Варианты Docker](../DOCKER.ru.md)

Менеджер хранит идентификацию Git в `git/config` в каталоге состояния. При переносе ручной установки с сокетом хоста сохранённый `gitconfig` используется как основа `git/config` при создании каталога `git`. Последующие развёртывания сохраняют управляемую конфигурацию.

Через `--image IMAGE` выберите тег, digest или совместимый образ. `--no-pull` использует имеющийся образ. Для другой службы вместо бота передайте команду запуска как `apply -- COMMAND ARG...`. Подготовьте образ без остановки через `deploy prepare`.

DinD и экземпляры с сокетом хоста используют образ для изолированных задач Docker. Менеджер передаёт полный адрес через `HIVE_MIND_DOCKER_ISOLATION_IMAGE`. По умолчанию задачи используют образ развёртывания, поэтому образ DinD хранится один раз. Для изменяемых тегов вроде `latest` менеджер фиксирует встроенный тег релиза, например `konard/hive-mind-dind:2.49.0`, только если он относится к тому же образу. `deploy prepare` и `apply` загружают отсутствующий тег. Для другого образа задайте `--task-image IMAGE`, ключ профиля `task-image=` или `HIVE_MIND_DOCKER_ISOLATION_IMAGE` в файле окружения. `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` в окружении должен быть тегом, например `2.49.0`, который объединяется с репозиторием образа. DinD с сокетом хоста пропускает только образ задач. Метка `io.github.link-assistant.hive-manager.task-image` показывает выбранный образ. `deploy prepare`, `apply` и `update` загружают явно заданную ссылку, даже если локальный тег есть. Для локальных образов используйте `--no-pull` вместе с `apply` или `update`.

<a name="migrate-persistent-bot-state"></a>

### Перенос постоянных данных бота

Подключите `<state-dir>/hive` с хоста к `/home/box/.hive-mind` корневого контейнера в режиме записи. Если подключить только каталоги авторизации, данные могут остаться в слое контейнера. При замене они потеряются, а Docker на хосте не сможет передать `state/solve-locks` контейнеру задачи. Команды `apply` и `update` проверяют новый контейнер до переключения. Для проверки действующего экземпляра запустите `deploy doctor` с тем же именем и каталогом данных.

1. Дождитесь опустошения очереди и завершения задач. Остановите бота. Сохраните контейнер и сделайте закрытую резервную копию всего каталога данных хоста. В неё не войдут файлы слоя контейнера.
2. Выберите источник. Режим `host` копирует `state/`, `logs/` и `merged-pr-sweeper.json` из корня каталога данных. Режим `container` копирует весь каталог `/home/box/.hive-mind` остановленного контейнера. Если данные есть в обоих местах, сохраните обе копии и сверяйте их без запущенного бота. Команда сохраняет оригиналы и отказывается перезаписывать даже пустой каталог `hive`. После резервирования переместите его в сторону. Если нужные данные уже в `hive`, пропустите перенос.
3. Используйте обычный профиль и образ. Подготовленный локальный образ нужен для назначения владельца файлов. Для SSH добавьте `--host HOST` перед каждым `deploy` и используйте пути целевой машины.

```bash
hive-manager deploy --profile ./instance prepare
hive-manager deploy --profile ./instance stop
# После резервирования выполните только одну команду переноса.
hive-manager deploy --profile ./instance migrate-state host
# hive-manager deploy --profile ./instance migrate-state container
hive-manager deploy --profile ./instance apply
hive-manager deploy --profile ./instance doctor
```

Для Control Center после копирования запустите обычный локальный или удалённый сценарий развёртывания версии [cc8679b](https://github.com/link-assistant/hive-mind-control-center/commit/cc8679b) или новее с прежними именем и каталогом. Перезапуск не меняет точки монтирования. При ошибке проверки сохраните копии и восстановите исходный контейнер.

На хосте подставьте имя экземпляра и установленный образ задач. Проверьте итоговый контейнер и запустите проверку путей DooD. Ожидаются `bind true` и канонический путь хоста, затем источник с окончанием `/hive/state/solve-locks` и цель `/home/box/.solve-locks`. Проверьте состояние бота перед возобновлением очереди.

```bash
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home/box/.hive-mind"}}{{println .Type .RW .Source}}{{end}}{{end}}' hive-mind
docker exec -i --user box hive-mind bash -c 'cd "$(dirname "$(readlink -f "$(command -v hive)")")" && node --input-type=module' <<'JS'
import { mkdir } from 'node:fs/promises';
import { resolveDockerIsolationMountSources } from './lib/docker/mount-namespace.mjs';
const source = '/home/box/.hive-mind/state/solve-locks';
await mkdir(source, { recursive: true, mode: 0o700 });
console.log(await resolveDockerIsolationMountSources({
  mounts: [{ source, target: '/home/box/.solve-locks' }],
  image: 'konard/hive-mind:latest',
}));
JS
```

<a name="profiles-and-remote-use"></a>

## Профили и удалённая работа

Создайте на целевом хосте профиль на каждое развёртывание. Значения буквальные, относительные пути отсчитываются от каталога профиля. Переопределения CLI добавляйте после `--profile`. По умолчанию имя контейнера `hive-mind`, каталог состояния `~/.hive-mind`. Для нескольких экземпляров задайте отдельные имена и пути.

```ini
name=hive-production
variant=dind
state-dir=./state
env-file=./telegram.env
```

Используйте обычную конфигурацию OpenSSH для ключей, проверки хоста, DNS и маршрутов. Менеджер отправляет свой скрипт Bash и флаги на хост. Базовые операции вроде `deploy backup` работают без установки Hive Mind на цели. Профиль, состояние, учётные данные и Docker находятся на цели. Параметры SSH указывайте перед командой.

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf update
hive-manager --host deploy@hive.internal --jump gateway,edge-bastion deploy status
hive-manager --host hive-production --tty deploy --tty exec -- bash
```

Укажите `ProxyJump` для псевдонима назначения, настройте `ProxyCommand` для транспорта SSH или используйте уже подключённый VPN. Для параметров OpenSSH в CLI применяйте `--ssh-config`, `--ssh-port` и повторяемый `--ssh-option`. При интерактивном Docker exec передавайте `--tty` по обе стороны `deploy`. При передаче по каналу или копировании файлов опустите оба. [Клиент OpenSSH](https://man.openbsd.org/ssh_config)

<a name="pinning-the-cli-host-package-and-image"></a>

### Фиксация версий CLI, пакета и образа

Установите CLI оператора из точного релиза npm или сохраните скрипт из соответствующего тега Git. Этот CLI передаёт программу Bash при каждом вызове SSH. Для обслуживания хоста укажите точный `HIVE_MANAGER_PACKAGE_VERSION`, например `2.48.0`. Значение передаётся в команде SSH без настройки пересылки окружения. Хост использует установленный `@link-assistant/hive-mind` при совпадении манифеста и наличии модуля. Иначе обслуживание на Node запрашивает точный пакет через npm и проверяет его. Для операций Python, включая `deploy global-tools`, `deploy tool-services`, проверяемые копии и восстановление комплектов, нужна установленная версия. Без фиксации выбирается установка, а запасной вариант npm использует `latest`. Теги npm могут меняться.

После установки на машине оператора и цели проверьте обе установки и фактическую диспетчеризацию. `HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1` сообщает в stderr название, версию и источник пакета — установка либо npm. Он передаётся через SSH с фиксацией версии и оставляет stdout команды доступным скриптам.

```bash
release=2.48.0 # Example host package version
hive-manager --version
ssh hive-production hive-manager --version
HIVE_MANAGER_PACKAGE_VERSION="$release" HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1 \
  hive-manager --host hive-production deploy disk --help
```

Выбирайте образ отдельно через `image=` в профиле или `--image`. Используйте тег релиза или digest. Опубликованные образы содержат обёртку менеджера и соответствующий пакет Hive Mind. Внутренние команды вроде `deploy tasks report` используют инструменты контейнера. Фиксация пакета хоста действует на самом хосте. Пакет развёртывания проверьте через `hive-manager --host hive-production deploy exec -- hive-manager --version`.

<a name="verifying-manually-installed-claude-code-and-stock-codex"></a>

### Проверка вручную установленных Claude Code и штатного Codex

Проверка среды принимает выпуски Claude
Code с корректной версией. Стандартные образы используют актуальный Codex
и выбирают GPT-6.3 Astra или более новую доступную версию Astra. Явные пути нативного хранилища
выбирают проверенный нативный адаптер. При ручной установке установите
актуальный стабильный `@openai/codex` и задайте `HIVE_MIND_ALLOW_STOCK_CODEX=1`
в окружении проверки и использующих её процессов Hive Mind.

```bash
HIVE_MIND_ALLOW_STOCK_CODEX=1 node src/verify-agent-runtime.mjs
```

Запустите из рабочей копии или установленного пакета Hive Mind. Codex
должен разрешаться в точку входа менеджера пакетов. Используйте
штатный режим со стандартным хранилищем. Аудит принимает проверенное штатное дерево
пакета или дерево выбранного штатного пакета. Если прежняя
установка оставила несовместимое дерево, остановите процессы Codex,
переместите `skills/.system` из затронутого каталога Codex, чтобы Codex создал его заново.
Оставьте `auth.json` и остальной домашний каталог Codex на месте.

Чтобы узнать этап ошибки, установите `HIVE_MIND_AGENT_RUNTIME_DEBUG=1`.

<a name="headless-sign-in"></a>

## Вход без графического интерфейса

Используйте `auth` для текущего пользователя цели, `deploy auth` — для `box` в контейнере. Вход использует CLI Claude, Codex, GitHub или Antigravity выбранного окружения. Для GitHub также нужен `gh-setup-git-identity`. Эти инструменты есть в образах. Используйте те же профиль или имя, что и при обновлении, чтобы сохранить данные в монтированиях состояния. Antigravity открывает интерактивное меню в терминале. Остальные команды входа работают через SSH со стандартным вводом и выводом, включая переходные хосты.

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude
hive-manager --host hive-production deploy --profile ./hive/production.conf auth codex
hive-manager --host hive-production deploy --profile ./hive/production.conf auth github
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude status
hive-manager --host hive-production --tty deploy --tty --profile ./hive/production.conf auth antigravity
```

- **Claude**. Откройте ссылку в браузере, вставьте код авторизации в запущенную команду и нажмите Enter по запросу.
- **Codex**. Разрешите вход по коду устройства в безопасности ChatGPT или настройках рабочего пространства. Откройте ссылку и введите показанный код. Команда ждёт подтверждения. [Аутентификация Codex](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)
- **GitHub**. Введите одноразовый код на [странице активации](https://github.com/login/device). Команда также настраивает идентификацию Git и HTTPS в целевом окружении.
- **Antigravity**. Выберите способ входа в меню `agy`. Команда `auth antigravity status` проверяет квоту аккаунта Google. Для входа в Linux среде выполнения `agy` нужны хранилище Secret Service и D-Bus. В управляемом развёртывании настройки и данные бесед хранятся в подкаталоге `antigravity` каталога состояния. Укажите `--provider antigravity`, чтобы включить его в проверенную резервную копию. Для отдельных исполнителей Docker задайте `GEMINI_API_KEY` в окружении развёртывания, чтобы запускатель задач передал ключ контейнеру. [Аутентификация Antigravity](https://antigravity.google/docs/install/?tab=cli)

Добавьте `status` к команде входа для проверки окружения. Для одноразовых кодов используйте закрытый терминал. Штатные команды и развёртывание без менеджера описаны в [ручном управлении](hive-manager-manual.ru.md).

<a name="updates-and-recovery"></a>

## Обновление и восстановление

```bash
hive-manager deploy --profile ./production.conf doctor
hive-manager deploy --profile ./production.conf prepare
hive-manager deploy --profile ./production.conf update
hive-manager deploy --profile ./production.conf rollback
```

Для каждого обновления используйте тот же профиль. Менеджер загружает и проверяет образ и конфигурацию Telegram до остановки прежнего контейнера. Он возвращает прежний контейнер при сбое запуска и сохраняет один остановленный для отката при успехе. Готовность определяет health check образа или несколько последовательных наблюдений за работающим контейнером. Ошибки службы ищите в журнале бота. Откат переключает контейнеры, используя общее состояние на момент отката. После прерывания запустите `deploy recover` для контейнеров в стадиях `.candidate` и `.previous`.

`apply` и `update` защищают экземпляр с активной работой. Перед загрузкой и перед остановкой менеджер от `box` запускает `$ --list --running` и ищет работающие или приостановленные выполнения start-command. По `/proc` он проверяет неизолированные процессы `solve`, `hive`, `task`, `fix` и `review`. При обнаружении печатает их и выходит с 75. При невозможной проверке код равен 1. `--wait SECONDS` ждёт указанное время, `--force` принудительно заменяет экземпляр и выводит прерванные работы. Проверка не видит очередь бота. Ожидание удерживает блокировку развёртывания, но бот может принять работу после последней проверки. Перед обновлением выполните `docker exec --user box "$name" hive-telegram-bot --drain`, затем `hive-telegram-bot --wait-for-idle`, чтобы осушить очередь. Новые задачи перестают приниматься, а новый экземпляр повторно ставит в очередь незапущенные запросы. `hive-telegram-bot --status` их перечисляет. Используйте образ с поддержкой команд (#4143). См. `examples/redeploy-after-drain.sh`.

```bash
hive-manager deploy --profile ./production.conf --wait 3600 update
hive-manager deploy --profile ./production.conf --force update
```

Если на хосте нет места или копий, передайте `--no-rollback` или задайте `keep-rollback=false`. После запуска нового контейнера менеджер удаляет заменённый и прежний `.rollback` и пытается удалить их образы. Новый образ и образ задач сохраняются. Docker сохраняет образы, используемые контейнерами или имеющие другой тег. `deploy rollback` недоступен до следующего обновления с сохранением отката. `--keep-rollback` переопределяет профиль.

Перед принятием существующей установки Docker определите вариант образа, монтирования, настройки и команду запуска. Сделайте копию и укажите тот же каталог состояния, если используется структура `.hive-mind`. Скопируйте состояние, находящееся только в старом контейнере. Проверьте конфигурацию через `hive-manager deploy --profile PROFILE --adopt --dry-run apply` и уберите `--dry-run` для продолжения. Менеджер сохраняет исходный ID для обновлений и откатов. При необходимости восстановите данные GitHub через `hive-manager deploy --profile PROFILE auth github`. Для сохранения нестандартных томов и монтирований используйте Compose.

<a name="maintenance-and-diagnostics"></a>

## Обслуживание и диагностика

Операции пакета доступны локально и в управляемом экземпляре. Параметры выводит `--help`.

| Назначение                 | Текущая оболочка                          | Управляемый экземпляр                            |
| -------------------------- | ----------------------------------------- | ------------------------------------------------ |
| Предпросмотр очистки диска | `hive-manager cleanup --dry-run`          | `hive-manager deploy cleanup --dry-run`          |
| Проверка настроек Claude   | `hive-manager configure-claude --verify`  | `hive-manager deploy configure-claude --verify`  |
| Аудит настроек агентов     | `hive-manager audit-config`               | `hive-manager deploy audit-config`               |
| Список сеансов Screen      | `hive-manager screens --list`             | `hive-manager deploy screens --list`             |
| Просмотр каталога моделей  | `hive-manager models --tool codex --json` | `hive-manager deploy models --tool codex --json` |
| Сверка связанных задач     | `hive-manager close-linked-issues --help` | `hive-manager deploy close-linked-issues --help` |
| Просмотр записей задач     | `hive-manager tasks list --running`       | `hive-manager deploy tasks list --running`       |

`deploy status` показывает состояние экземпляра, `deploy logs` принимает параметры Docker logs, `deploy doctor` проверяет место, Docker и среду пакета. `deploy disk` измеряет хост и задачи в заданных пределах, `deploy diagnose` показывает ресурсы, код выхода и OOM. `deploy start`, `stop` и `restart` управляют контейнером. На systemd `deploy docker-service status` проверяет демон, `deploy docker-service start` запускает его. `deploy reboot --confirm` запрашивает перезапуск хоста с соответствующими правами. `audit-config --repair` восстанавливает глобальные настройки агентов и помещает поддерживаемые отклонения в карантин.

<a name="profile-scoped-auto-fix"></a>

### Автоисправление в пределах профиля

Выполняйте `deploy auto-fix` на хосте демона Linux с Node.js 24.15.0 или новее и локальным Unix-сокетом. Используйте одинаковый релиз менеджера на хосте и в развёртывании. Задачи проверяются от `box`. Для восстановления нужен доступ к демону задач и его хранилищу из экземпляра. Ремонт записей требует start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 или 1.2.2. Применение и статус запускайте от root с `flock`. Для необязательного запуска демона нужны systemd и штатный сокет. Передайте профиль и параметры OpenSSH. Профиль читается на цели.

Предпросмотр возвращает JSON, читает время работы хоста, ограниченные счётчики журнала и состояние Docker. Проверяются память и доступные блоки и inode файловых систем хоста, состояния, квитанций и демона. Из хранилища извлекаются задачи, наблюдаемые процессы и прежние подключения, а также работающие контейнеры без записи. Наблюдатель проверяется на конкретный момент. Исполнение без наблюдаемого процесса требует проверки оператором. Текущие контейнеры и наблюдатели сохраняются.

Передавайте политику каждого запуска. По умолчанию автоисправление наблюдает. Необязательные изменения выполняются по порядку.

1. `--start-docker` разрешает запуск неактивной службы Docker в systemd, `--start-instance` — остановленного экземпляра. Когда дальнейшие этапы не видны, разрешайте каждый запуск отдельно. После запуска выполните предпросмотр снова.
2. `--cleanup-preview UUID` утверждает файлы последнего успешно завершённого `deploy cleanup --scoped --instance-only --dry-run` для профиля и текущего контейнера. В область входят только допустимые файлы кэша APT в записываемом слое. Перед удалением проверяются память и идентичность файлов. Просмотрите состояние и список перед добавлением UUID. С этой опцией выполняйте предпросмотр от root для доступа к закрытой квитанции.
3. Повторите `--repair-record UUID` для каждого точного отсоединённого возобновления с безопасно исправляемой записью. Менеджер перепроверяет запущенный контейнер и пропускает ремонт при наличии наблюдателя. Перед утверждением проверьте попытку через `tasks status UUID`.
4. `--recover-limit COUNT` рассматривает до 10 первых повторов подтверждённых сбоев памяти. Для известного сбоя псевдонима Telegram или последующей допустимой попытки используйте `--recover-execution UUID --recover-attempt NUMBER [--max-resumes COUNT]`. Пропускаются активные и приостановленные группы, отслеживаемые ботом или наблюдателем попытки и устаревшие сбои. Перед запуском проверяются принадлежность остановленного контейнера и место для снимка. Квитанция сохраняет приём и номер попытки. Узнайте результат через `deploy tasks status UUID`.

Передавайте одинаковые флаги на просмотр и применение. Перед digest изучите `phases`, `blockers` и `actions`. Null означает отсутствие предложенных изменений. Digest связывает развёртывание, загрузку и рассмотренные действия. Применение пересчитывает план и проверяет экземпляр и ресурсы перед изменением. Заблокированная попытка может соседствовать с допустимым действием. Проверьте весь список даже после применения.

```sh
hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2 --apply sha256:PLAN_SHA256
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status --run RUN_UUID
```

Применение возвращает ID, а воркер продолжает работу на хосте. Он удерживает исключительную блокировку имени экземпляра и записывает закрытые устойчивые квитанции в `/var/lib/hive-manager/auto-fix/<name>/`. После разрыва SSH проверьте статус. После сбоя хоста или воркера действие `running` в квитанции `interrupted` могло выполниться. Квитанция `uncertain` означает неподтверждённое изменение. Сверьте ID Docker, очистку, попытку и наблюдателя с текущим состоянием. Затем подготовьте новый план и примените с `--after-interruption RUN_UUID`. Завершённые действия остаются в старой квитанции. Повтор последнего завершённого digest вернёт её.

Для возможного восстановления состояния и кэша сделайте копию перед ремонтом или очисткой. Запущенный экземпляр можно явно остановить после проверки, что активные работы сохранятся. Изменения демона на общем хосте проверяйте отдельно. Оставьте исправленное выполнение и наблюдатель вместе, пока задача работает. Исследуйте возобновление по сохранённому контейнеру и истории, при необходимости используйте штатную паузу или остановку. Очистка удаляет утверждённые файлы кэша. Восстановите копию или заполните кэш снова.

Выбор хоста, политика, расписание и назначения инцидентов остаются у вызывающей стороны. Публикацию разрешайте отдельно через команды ниже. JavaScript на хосте может импортировать `previewAutoFix(options)`, `applyAutoFix(options, approval, { afterInterruption })` и `getAutoFixStatus({ name }, { runId })` из `@link-assistant/hive-mind/hive-manager`.

<a name="scoped-tool-maintenance"></a>

### Обслуживание инструментов в заданных границах

По умолчанию каждая команда показывает план и пишет квитанцию JSON в stdout. Сохраните её для планировщика или отчёта. После проверки добавьте `--apply`.

```bash
hive-manager deploy --profile PROFILE update-dependencies gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --apply gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --all
```

Команда зависимостей запускает Bun в целевом экземпляре от `box`. Использует `BUN_INSTALL_GLOBAL_DIR` при наличии либо глобальный каталог под `BUN_INSTALL` или `~/.bun`. Предпросмотр показывает предложенные версии. Перед применением копируются имеющиеся `package.json`, `bun.lock` и `bun.lockb` в `~/.hive-mind/state/tool-maintenance/dependency-backups/`. Квитанция содержит путь копии, версии, суммы до и после и вывод Bun. При сбое копия сохраняется. Для отката восстановите манифест и формат lock-файла в исходном каталоге Bun, удалите созданные при сбое lock-файлы с исходной суммой null и переустановите зависимости. Храните каталог в постоянном монтировании состояния.

Две другие операции запускаются от root на хосте Docker с установленным менеджером и Python 3.11 или новее. Для SSH укажите разрешённого пользователя root через `--host`. `tool-services` также требует Linux pidfd.

```bash
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json --apply
hive-manager deploy --profile PROFILE tool-services --tools codex,claude
hive-manager deploy --profile PROFILE tool-services --tools codex,claude --apply
```

Храните список разрешений на хосте Docker. В профиле можно указать `tool-policy=stage-tools.json` относительно самого профиля. Объекты `codexMcp` и `claudeMcp` задают точную регистрацию каждого разрешённого имени в формате инструмента. Пример разрешает Playwright для обоих инструментов с опубликованными аргументами Control Center.

```json
{
  "codexMcp": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  },
  "claudeMcp": {
    "playwright": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  }
}
```

Пустой список — `{}`. В развёртывании с политикой запуска Hive Mind она также должна выполняться до приёма задачи. На общем хосте согласуйте правила общих уровней root и системы. Аудит охватывает домашние каталоги бота, root бота и root хоста, настройки Codex и Claude на хосте и в развёртывании. Сохраняются штатные навыки Codex, учётные данные, журнал сеансов, настройки задач и ограничения прав. Применение сохраняет исходные настройки и перемещённые расширения в карантине для root под `/var/lib/hive-manager/tool-maintenance/quarantine/`. Отдельно примонтированные файлы переписываются на месте. Аудит возвращает ненулевой код при отклонении или небезопасной настройке. Применение возвращает ненулевой код при оставшихся нарушениях.

Очистка служб выбирает известный управляемый Codex app-server, обновляющий процесс и осиротевшие помощники браузера Claude. Добавьте `--include-host` для допустимых помощников хоста. Квитанция перечисляет активные или нераспознанные задачи, процессы переднего плана, управляющие терминалы, владельцев и дочерние процессы. Хранилище start-command читается без сверки или обновления кэша. Перед сигналом проверяются установка, задача и конкретный экземпляр процесса. Сначала остановка обновляющего процесса, затем SIGTERM, а при необходимости после перепроверки — SIGKILL.

Планировщики Control Center могут переключиться на эти команды после обновления развёртывания и пакета хоста. Сравните JSON с текущей инструкцией на тестовом окружении, проверьте копии, границы сохранения и препятствия служб. Развёртывание закреплённого образа возвращает его зависимости. [Классификатор нагрузки](../../tests/queue-work-accounting-4021.test.mjs) не учитывает простаивающие демоны при приёме в очередь.

Команды `tasks status ID`, `tasks stop ID` и `tasks report --collect ID` принимают UUID сессии, UUID выполнения или URL репозитория, задачи или PR. URL выбирает все совпадения в порядке UUID. Останавливаются только активные задачи. Доступны `--output-format json`, `text` и `links-notation`. JSON возвращает массив для URL и объект для UUID. Проверяйте `launchPending` и `stopPending` до подтверждения завершения.

Для Docker параметр `tasks stop ID --stop-timeout 2` даёт две секунды до принудительной остановки. По умолчанию отводится три секунды, через `HIVE_MIND_STOP_TIMEOUT_SECONDS` можно задать до 60 секунд. Для немедленной остановки используйте `--force`. В Telegram `/stop URL` останавливает задачи, `/stop URL --force` требует немедленной остановки, а `/stop` без аргументов приостанавливает приём задач в чате.

Ожидающие задачи Codex используют общий реестр рядом с файлом входа. Проверка доступа выполняется при смене учётных данных, периодически и при сбросе лимита. Выход удаляет общие учётные данные. Если проверка прошла, но демон сообщает об отзыве доступа, сохраните новый вход, выполните `codex app-server daemon restart`, заново откройте клиент и проверьте доступ. См. [Codex #69820](https://github.com/openai/codex/issues/69820) и [#54184](https://github.com/openai/codex/issues/54184).

`tasks report` считает состояния и выводит недавние сбои с кодами и сведениями о памяти в JSON. `tasks attach ID --read-only` подключается к текущей задаче, `tasks resume ID` возобновляет запись, `tasks resume-all` сверяет активные записи и наблюдатели. `tasks cleanup-dry-run [ID]` показывает план очистки устаревших записей или контейнеров, `tasks cleanup [ID]` применяет его. `tasks alias` и `tasks rename` управляют именами. `tasks upload-log ID` запускает очищенную загрузку. Возможности определяет установленная версия [start-command](https://github.com/link-foundation/start).

Команда `tasks list --limit NUMBER` выводит последние записи в выбранном формате. В образах Hive Mind используется стандартный start-command 1.2.2. Для версии 1.2.1 примените приведённый ниже скрипт совместимости, чтобы сохранить восстановленное время запуска контейнера. В start-command 1.0.4 или 1.1.0–1.1.2 команды `tasks status`, `$ --status` и `$ --list` исправляют запись о незавершённом запуске после выхода локального процесса запуска. Команды проверяют метки выполнения и сеанса Docker, идентификатор контейнера и время его запуска и завершения. Затем они блокируют хранилище, сохраняют код выхода и отметки времени и сбрасывают `launchPending`. Если процесс запуска ещё активен, Docker не подтвердил завершение, запись изменилась или хранилище занято, запись остаётся без изменений.

В версии 1.1.0–1.1.2 каждый опрос записывает сведения об удалении и паузе в журнал без блокировки хранилища. Они сразу видны при чтении и попадают в хранилище при следующей записи. Версия 1.0.4 пропускает запись при занятой блокировке. Зеркало Links использует отдельную блокировку. Перед остановкой запуска Docker повторяет попытку получить блокировку. Если запись завершения не удалась, подтверждение остановки позволяет сверить резервирование при следующем запросе даже после удаления. Для диагностики задайте `START_DEBUG=1`. При `LAUNCH_PERSISTENCE_FAILED` выполните `tasks report --incident ID` с идентификатором сеанса или выполнения, чтобы сопоставить ошибку блокировки с кодом выхода Docker.

На отдельном хосте со start-command 1.0.4 или 1.1.0–1.1.2, установленным через npm, примените тот же патч из установленного пакета Hive Mind. Скрипт также содержит прежние исправления очистки и сбора данных о завершении для версий 0.48.0 и с 1.0.0 по 1.0.2.

```bash
npm_root="$(npm root -g)"
bash "$npm_root/@link-assistant/hive-mind/src/hive-manager/task/apply-start-command-fixes.sh" "$npm_root/start-command"
```

Перед удалением контейнера сохраните сбойную задачу через `tasks backup-container CONTAINER --output NEW_DIRECTORY` и просмотрите удаление через `tasks cleanup-backed-up NEW_DIRECTORY`. Передайте digest с `--apply SHA256`, чтобы удалить лишь точный остановленный контейнер после проверки суммы копии и ID. Для старого контейнера без меток добавьте `--execution UUID`. Менеджер проверяет контейнер, сеанс и код выхода по записи. Для `deploy tasks` выберите каталог постоянного монтирования с местом. Закрытая копия — плоский экспорт. Осмотрите её через `tar -tzf NEW_DIRECTORY/filesystem.tar.gz`. Данные монтирований и журналы сохраните отдельно. [Docker export](https://docs.docker.com/reference/cli/docker/container/export/)

<a name="host-storage-reporting-and-cleanup"></a>

### Отчёт и очистка хранилища хоста

`hive-manager deploy disk` показывает ёмкость и inode, образы, тома, выбранные данные демона и каталоги хоста, отдельные записываемые слои и журналы, включая остановленные и приостановленные задачи. Передайте `--name` и профиль перед `disk`, чтобы связать контейнеры с записями бота и URL задач или PR. Хранилище читается напрямую с пределом 16 МиБ. `--budget SECONDS` задаёт бюджет измерений, 60 секунд по умолчанию и до 180. Недоступные поля имеют `null`, пояснения находятся в `issues`. Измеряйте слои и тома на хосте с доступом на чтение. Отдельная подробная оценка Docker доступна через `disk --docker-summary`.

Запускайте ограниченную очистку от root на Linux-хосте демона. Требуются Node.js 24.15.0 или новее, локальный Unix-сокет Docker и `flock`. Для удаления в задаче нужны Node.js 24.15.0 или новее, проверенный записываемый слой overlay и проверяемый freezer cgroup v2. Воркер проверяет закреплённый архив disk-space-saviour перед сканированием и обрабатывает области по одной.

```sh
hive-manager deploy cleanup --scoped --dry-run
hive-manager deploy cleanup --scoped --status
hive-manager deploy cleanup --scoped --apply PREVIEW_ID
hive-manager deploy cleanup --scoped --status
```

По умолчанию выполняется просмотр. Перед применением проверьте итоговый статус и `previewFile`. Повторное сканирование рассматривает только утверждённые совпадающие файлы. Пропускаются остановленные и приостановленные задачи, монтирования, хранилища Docker и containerd, активные файлы и файлы только в образе. Владельцы каталогов сохраняются. Воркер удерживает блокировку и пишет статус в `/var/lib/hive-manager/scoped-cleanup`. После разрыва SSH проверьте `--status`. При остановке из-за давления, сбое воркера или частичном применении нужен новый план. Требуются 1 536 МиБ доступной памяти, RSS демона до 2 560 МиБ и запас 256 МиБ в ограниченной cgroup воркера или демона. Проверьте результат каждой области перед использованием оценок.

<a name="failed-task-preservation"></a>

### Сохранение сбойных задач

Для остановленных overlay-контейнеров на хосте используйте `hive-manager deploy tasks preserve-layer CONTAINER --output NEW_DIRECTORY` от root. Для старого контейнера без меток передайте `--execution UUID`. Закрытая квитанция включает tar записываемого слоя с числовыми владельцами, правами, ACL и расширенными атрибутами, данные контейнера, запись start-command, журнал и сохранённые stdout/stderr Docker. Сохраните монтирования отдельно по списку в `container.json`. Сохраните исходный образ, если слой нужно интерпретировать поверх базовой системы. Для whiteout и метаданных overlay нужно совместимое восстановление.

Проверьте копию и текущий ID через `hive-manager deploy tasks cleanup-preserved NEW_DIRECTORY`. Передайте digest с `--apply SHA256`, чтобы удалить только этот остановленный контейнер. Для плоского экспорта используйте `tasks backup-container`.

По умолчанию `deploy disk` и `deploy tasks preserve-layer` читают записи задач из выбранного развёртывания. Укажите `--local-records`, чтобы выбрать хранилище хоста демона. При ошибке чтения хранилище не меняется. Перед удалением менеджер проверяет новые и изменённые файлы слоя. При изменениях сохраните слой в новом каталоге. Если результат удаления неизвестен, проверьте полный ID контейнера перед повтором.

`tasks recover-failed` показывает первые повторы отсоединённых задач Docker с подтверждённым исчерпанием памяти. Пропускаются активные и приостановленные группы, задачи под контролем бота, остановленные оператором и сбои после которых уже есть успех. Дайте боту сверить состояние после перезапуска и проверьте последнюю попытку через `tasks status UUID`.

По UUID и номеру попытки выберите сбой Telegram solve с кодом 127 или поздний подтверждённый сбой памяти. Выберите `--max-resumes` по политике, по умолчанию 1, максимум 10. Учитываются автоматические перезапуски. Пример проверяет вторую попытку и разрешает ещё один повтор.

```bash
hive-manager tasks status UUID
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2 --apply --wait 60
```

`snapshot` показывает размер записываемого слоя, требуемые байты (удвоенный слой плюс 10 ГиБ) и минимальное доступное место в файловых системах образов. Выполняйте восстановление там, где видно хранилище демона. Если демон внутри развёртывания, используйте `deploy tasks`. `--apply` перед передачей start-command перепроверяет попытку, контейнер и место. Восстановление псевдонима запускает `solve` с сохранёнными аргументами и выбранным инструментом. Если в ограниченном хвосте журнала есть ID сеанса, он заменяет устаревший `--resume`. `--wait SECONDS` отслеживает запущенную попытку и возвращает ненулевой код при блокировке, сбое или незавершённости.

Для исторических записей с ручной проверкой сохраните [инструкцию Control Center по восстановлению и отчётам](https://github.com/link-assistant/hive-mind-control-center/issues/1). Перед действием проверьте предпросмотр и `tasks status`.

`tasks check-uploads` наблюдает процессы загрузки и очистки того же пользователя Linux. По умолчанию отмечаются процессы старше 30 минут со средней нагрузкой от 80% одного CPU за три секунды и без прогресса ввода-вывода. `--terminate PID` посылает сигнал после перепроверки процесса и прогресса.

Выполните `tasks repair-records [UUID]`, когда отсоединённое возобновление Docker уже работает, а в записи видна старая завершённая попытка. Предпросмотр проверяет точные метки, время запуска, снимок и команду. Через `--apply` примите подходящий снимок и подключите наблюдателя завершения. Поддерживаются хранилища start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 или 1.2.2. Для уже работающих записей используйте `tasks resume-all`.

`tasks report --group` считает повторные сбои, включая попытки задач, впоследствии завершившихся успешно, и группирует по бэкенду, классификации и коду. `tasks report --incident UUID --attempt NUMBER --destination OWNER/REPO` показывает один подтверждённый сбой, по умолчанию последний. Для существующей открытой задачи добавьте `--follow-up ISSUE_NUMBER`. После проверки JSON выполните `--publish REVIEW_DIGEST` для задачи или утверждённого комментария. Отчёт включает ID, время, бэкенд, выход и классификацию. Журнал при необходимости загрузите отдельно через `tasks upload-log ID`.

Предупреждение `LAUNCH_PERSISTENCE_FAILED` означает, что Docker запустил контейнер, но сохранить запись о выполнении не удалось. Менеджер учитывает сеанс и соответствующее выполнение один раз и относит сбой к группе `launch-persistence-failed`. Передайте любой из двух UUID с `--collect` или `--incident`. Если запись о выполнении доступна, оба идентификатора указывают на одну попытку. Предпросмотр отчёта о сбое запуска доступен и по одной записи сеанса без кода выхода.

Данные включают предупреждение о запуске и, при наличии журнала, флаг `zeroTurns`. Если запуск прерван, блокировка старта не снята и нет признаков выполнения команды, выставляется и флаг `taskNeverStarted`. Блокировка с таймером может сняться автоматически. В предпросмотр отчёта попадают только известные поля предупреждения и распознанная ошибка блокировки базы данных. Произвольный диагностический текст исключается.

`tasks report --group --by-signature` также группирует известные исходы, включая пустой репозиторий, изменённую рабочую копию, исчерпанные перезапуски и лимит вывода Codex. Читается до 512 КиБ с конца попытки. При недостатке данных группа не получает сигнатуру.

`tasks report UUID [--attempt NUMBER]` — сокращение для `tasks report --collect UUID [--attempt NUMBER]`. Команда проверяет до 4 МиБ журнала попытки и указывает сигнатуры сбоев, короткие успешные запуски, число повторов и подключений, повторяющиеся команды, вызовы MCP и сообщения. Результат содержит числа и классы без строк журнала. Для истории нужны смещения, разделяющие попытки.

Для повторных сбоев используйте `--routes /path/to/routes.json` вместо `--follow-up`. Файл читает окружение команды, поэтому с `deploy tasks` поместите его в контейнер. Скопируйте `backend`, `kind` и `exitCode` из `tasks report --group` и добавьте номер задачи выбранного репозитория. Для маршрута по причине скопируйте необязательное `signature` из `tasks report --group --by-signature`.

```json
[{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }]
```

Маршрут к открытой задаче показывает комментарий, без совпадения — новую задачу. Необязательное `signature` из `--collect`, например `codex-oom` или `stream-close-timeout`, имеет приоритет перед совпадением одной группы. Для выхода Docker по сигналу проверьте связь с журналом хоста и добавьте `--host-signature NAME`. Отчёт включает эту связь и может маршрутизировать по сигнатуре. Правки задачи или данных предпросмотра делают digest недействительным.

Проверьте исторические отчёты через `--reconcile`. Сверяются точные метки выполнения и попытки в задачах и комментариях. Передайте `--legacy-ledger FILE`, чтобы также проверить экспорт `auto-fix-reports.json` из Control Center. Предпросмотр сверки не выдаёт digest публикации.

```bash
hive-manager tasks report --incident UUID --attempt 2 --destination OWNER/REPO \
  --routes /path/to/routes.json --reconcile --legacy-ledger /path/to/auto-fix-reports.json
```

Для закрытого маршрута предпоказ ссылается на задачу и сравнивает дату закрытия с публикацией установленного релиза Hive Mind. Для другой версии задайте `--installed-version VERSION`. Закрытие после релиза может означать, что исправление ещё не развёрнуто. Закрытие до или в момент выпуска указывает на возможную регрессию. Используйте пакетный процесс ниже. Для уже опубликованной попытки возвращается существующий URL GitHub.

<a name="incident-batch-planning-and-publication"></a>

### Пакетное планирование и публикация инцидентов

Сохраните снимок выполнений через `$ --list --output-format json` и оставьте журналы на машине с записями. В файле выбора укажите фиксированный интервал завершения либо точные UUID и номера попыток.

```json
{
  "window": { "from": "2026-11-20T00:00:00Z", "to": "2026-11-21T00:00:00Z" },
  "installedVersion": "2.48.0",
  "limit": 20
}
```

Нижняя граница включается, верхняя исключается. В интервал можно добавить массив UUID `executions`. Для точных попыток используйте `"attempts": [{ "uuid": "12345678-1234-1234-1234-123456789abc", "attempt": 2 }]` вместо `window`. Запишите версию запуска. Точный выбор может переопределять `installedVersion` и указывать проверенное `hostSignature` из `deploy diagnose` для выхода Docker по сигналу. Предел по умолчанию 20, максимум 100. При превышении сузьте окно до сохранения плана.

```bash
umask 077
hive-manager tasks report-batch plan --records executions.json --selection window.json --output preview.json
```

По умолчанию план — локальный файл владельца без digest публикации. Опустите `--records` для чтения текущего хранилища. План включает подтверждённые ненулевые выходы, в том числе старые сбои позднее успешных задач. Читается до 512 КиБ между сохранёнными смещениями на попытку, сохраняются классы и счётчики. Исходные журналы, команды и разговоры не попадают в план и отчёт.

Для сверки GitHub укажите в политике одобренный репозиторий, ожидаемую видимость и разрешённые действия. Пустой массив `allow` оставляет только просмотр. Открытый маршрут может дать `comment`, отсутствие совпадения — `create-issue`, подходящий закрытый маршрут — `regression-issue`. Добавьте маршруты из групп сбоев, как для одиночных отчётов. По умолчанию включается доступная сигнатура. Задайте `includeLogEvidence`, чтобы добавить сводные данные ограниченного журнала.

```json
{
  "destination": "OWNER/REPO",
  "visibility": "private",
  "allow": ["comment", "create-issue"],
  "routes": [{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }],
  "includeLogEvidence": true
}
```

```bash
hive-manager tasks report-batch plan --records executions.json --selection window.json \
  --policy policy.json --legacy-ledger auto-fix-reports.json --output reviewed.json
hive-manager tasks report-batch apply --plan reviewed.json --approve REVIEWED_DIGEST \
  --legacy-ledger auto-fix-reports.json
```

Проверьте действия, назначения и тексты в `reviewed.json`, затем перенесите digest `sha256:` в команду применения. Необязательный реестр — экспорт `auto-fix-reports.json` Control Center только для чтения. Если он участвовал в планировании, передайте актуальную версию при применении. Дубликаты определяются по назначению, точным меткам в GitHub, историческому реестру и квитанциям в каталоге менеджера.

Закрытый маршрут показывает даты публикации релиза и закрытия задачи. Если задача закрыта после релиза или одна из дат недоступна, отложите отчёт для проверки. Закрытие до релиза или в день выпуска может быть регрессией. Для связанной новой задачи включите `regression-issue` и проверьте свежий план. Перед записью менеджер перепроверяет маршрут и данные о релизе.

Храните утверждённый план вместе с состоянием менеджера. Квитанции пакета находятся в `HIVE_MIND_STATE_DIR` или `~/.hive-mind/state` и общие для планов одного репозитория. При частичном успехе повторите тот же план и digest. Подтверждённые квитанции используются снова, а запись с потерянным ответом сверяется по точным меткам. Неопределённая запись блокирует текущие и следующие действия. Посмотрите задачу или комментарий и повторите после появления метки. Если уполномоченный оператор подтвердил отсутствие записи GitHub, перенесите в закрытую копию только указанную ожидающую запись. Сохраните подтверждённые квитанции.

Интеграция Control Center может использовать `planIncidentBatch` и `applyIncidentBatch` из `@link-assistant/hive-mind/hive-manager`. Храните планы и политику в развёртывании, которому принадлежат записи. Публикации пакетов используют один каталог состояния.

<a name="telegram-queue-recovery-review"></a>

### Проверка восстановления очереди Telegram

После перезапуска сохраните подробные старый и новый журналы в закрытом каталоге. Вокруг перезапуска используйте `deploy logs --timestamps` с `--until` и `--since`. В обоих журналах нужна строка инициализации очереди. После сверки бота выполните `tasks recover-queue --previous previous.log --current current.log`. Сопоставьте кандидатов с очередью, записями и зависимостями.

Проверьте и `pending`, и `unresolved`. Во втором списке показаны конфликты идентификаторов и возможные совпадения с другим идентификатором. Даже одинаковые тексты могут относиться к разным запросам. Перед повторным запуском сверьте каждый запрос с сохранённой записью о приёме. Полноту восстановления по журналу подтвердить нельзя.

Храните запрос в разрешённом чате или закрытой локальной копии. Для локальной проверки повторите команду с `--include-commands`, а для сохранения создайте файл с `umask 077`. Сверьте текст с исходным сообщением, подтвердите с автором цель, инструмент, аргументы, промпт и зависимости. Если оригинал отсутствует или неоднозначен, найдите его в разрешённом чате или уточните у автора. Повторите отправку один раз через тот же чат и проверьте очередь или хранилище. В отчётах используйте ID и очищенные данные. Исходные запросы и журналы очереди храните закрыто.

На хосте Linux команда `deploy docker-service live-restore` проверяет сохранение работы контейнеров при недоступном демоне. На хосте systemd с `jq` и `flock` запустите от root с `--apply`. Команда проверяет и копирует `/etc/docker/daemon.json`, перечитывает `docker.service` и сверяет работающий демон. Если настройка не действует, возвращает прежний файл. [Docker live restore](https://docs.docker.com/engine/daemon/live-restore/)

При доступе к журналу systemd добавьте `deploy diagnose --since '1 hour ago'` для ограниченной истории службы Docker и ошибок памяти ядра. Журнал доступен и без контейнера или демона. Для работающего экземпляра `deploy diagnose --task UUID --attempt NUMBER` ограничивает оба запроса временем задачи. Каждый запрос выдаёт до 80 пересекающихся записей. Около завершения попытки остановка и запуск Docker сопоставляются как `daemon-restart`. С `jq` и журналом прошлой загрузки определяется `host-reboot`, если выключение записано, или возможный `host-reset` при внезапном обрыве. Проверьте полноту событий перед использованием. На Linux `deploy diagnose --resources` добавляет доступные счётчики памяти, CPU, давления и PID cgroup v2, ожидание потоков, ограниченную таблицу браузеров и общую память.

Получите контейнерный PID зависшего браузера или агента через `deploy exec -- ps -eo pid,comm` и запустите `deploy diagnose --process PID`. Снимаются счётчики байтов и операций чтения-записи, номер syscall и очереди Unix-сокетов в начале и конце. Команда выполняется от `box` в контейнере. Очереди читаются через диагностику ядра из Python 3, недоступные показания помечаются. Для отдельного контейнера задачи укажите `deploy --name TASK_CONTAINER diagnose --process PID`.

Выполните `tasks check-browser PID` от пользователя браузера в том же пространстве процессов Linux для снимка дерева headless Chromium. Для задачи выбранного демона используйте `deploy --name TASK_CONTAINER tasks check-browser PID`, для дочернего контейнера DinD — `deploy exec -- docker exec --user box TASK_CONTAINER hive-manager tasks check-browser PID`. `--transcript SESSION.jsonl` проверяет в сеансе Claude простаивающий браузер Playwright с высокой нагрузкой, включая вызовы субагентов. Для одобрения нужны полные ограниченные транскрипты. `--detached` проверяет, принял ли браузер init. Изучите активность и передайте `--terminate sha256:HEX` с одобрением выбранного браузера. Менеджер повторяет проверку и отправляет SIGTERM при совпадении. Открытая страница браузера теряется.

Команды обслуживания используют фильтр учётных данных терминала. `deploy logs`, `deploy exec` и потоки копирования несут вывод службы. Проверьте его перед передачей.

`archive-session FILE` выводит очищенную локальную копию в stdout. `archive-sessions --repo OWNER/REPO --output NEW_DIRECTORY` ищет неактивные сеансы Claude и Codex, проверяет публичность источника и готовит очищенные файлы и манифест. Источник определяется метаданными Codex и клонированием Claude. Субагент Claude без своей рабочей папки наследует репозиторий родителя. `--only claude` или `--only codex` выбирают один формат. По умолчанию до 20 экспортов. `--min-age MINUTES` задаёт тот же порог простоя, что и планировщик, по умолчанию 10 минут после изменения. Уменьшайте только при завершённом сеансе. Транскрипты больше 40 МиБ очищаются потоком и разбиваются на части JSONL до 40 МиБ по границам записей. Набор получает одну запись манифеста и маркер ревизии. Слишком большая запись отмечается в stderr и в `omissions.oversized-record`. Прочие лимиты, включая объём пакета, видны в `omissions`. При установленном Conversation CLI добавьте `--lino` для копии Links Notation каждой записи или части. Проверьте подготовленные файлы на личные и закрытые данные перед публикацией. [Conversation CLI](https://github.com/link-assistant/conversation/tree/e548823507862f237ce58cb2915bf336f29a725c)

`--tool-results` включает очищенные вложения Claude подготовленных транскриптов. Выбираются неактивные обычные файлы `.txt`, `.log`, `.json` и `.jsonl` до 4 МиБ каждый, максимум 100 вложений или 40 МиБ за экспорт.

```bash
( umask 077; hive-manager --host hive-production deploy archive-session /home/box/.claude/projects/example/session.jsonl > session.redacted.jsonl )
hive-manager archive-sessions --repo link-assistant/hive-mind --output ./session-review --tool-results
```

`archive-publish` перечисляет точные файлы и даёт digest, привязанный к видимости и ветке назначения. После проверки всех файлов передайте digest с `--apply` для одного обычного коммита. У назначения должна быть ветка по умолчанию и право push для настроенных данных Git. Менеджер перепроверяет видимость источника и сканирует файлы перед отправкой. При подготовке удаляются распознаваемые сведения документов и исключается репозиторий известной утечки Control Center. Разрешены манифест и до 300 артефактов, всего до 256 МиБ и до 64 МиБ на файл. Нумерованные части JSONL до 40 МиБ публикуются после проверки только в закрытое назначение.

```bash
hive-manager archive-publish ./session-review --destination example/session-archive
hive-manager archive-publish ./session-review --destination example/session-archive --apply REVIEW_DIGEST
```

Для назначения с начальной веткой и README запустите `hive-manager archive-publish --initialize --destination example/session-archive --visibility private` с правами GitHub CLI на создание репозиториев. При необходимости явно выберите `public` или `internal`.

Для накопившихся записей и плановых пакетов используйте `archive-sessions --published-in example/session-archive`. Менеджер читает индекс Git источника в назначении без скачивания прежних журналов. Уже опубликованная ревизия с теми же параметрами и вложениями пропускается. Изменённый транскрипт или вложение снова подходят. Индекс и проверенный архив публикуются одним коммитом.

Для cron или таймера systemd используйте `archive-sessions --repo example/project --publish-private example/session-archive`. По умолчанию готовит до трёх новых ревизий, ищет остаточные учётные и идентификационные данные, проверяет закрытость назначения перед push и удаляет временные файлы. Запускайте от владельца каталогов сеансов с доступом Git и GitHub к цели. Настройте отдельный запуск для каждого источника. Прежние файлы назначения сохраняются. Менеджер считает ревизии по своему индексу.

Когда планировщик сообщает `review-required`, подготовьте пакет с теми же параметрами. Передайте `--published-in`, чтобы пропустить уже индексированные ревизии закрытого архива.

```bash
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./numbered-review
hive-manager archive-publish ./numbered-review --destination example/session-archive --private
```

Проверьте список файлов и передайте digest через `--apply`. Затем планировщик сможет пропустить нумерованную ревизию по маркеру.

Для очистки по источнику передайте `--known-secrets-file /path/to/private-literals.txt` в `archive-sessions`. Используйте те же литералы, что настроены в планировщике. Файл держите вне архива с доступом только для его пользователя. По одному литералу UTF-8 в строке. Пустые строки и пробелы по краям игнорируются, символы regex буквальны. Для `archive-publish` при просмотре и применении нужен одинаковый набор. Оба способа публикации требуют закрытого назначения при дополнительных литералах. Совпадение в любом итоговом файле, включая конвертированный, блокирует публикацию.

<a name="import-an-existing-private-archive"></a>

### Импорт существующего закрытого архива

Приостановите планировщик и запишите коммит назначения. Для импорта используйте те же корни и параметры `--only`, `--lino`, `--tool-results`, `--min-age`, `--known-secrets-file`, что и для последующего экспорта.

```bash
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt --apply REVIEW_DIGEST
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./first-increment --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-publish ./first-increment --destination example/session-archive --private --known-secrets-file /path/to/private-literals.txt
```

Предпросмотр перечисляет совпавшие старые метаданные и маркеры, причины пропусков и коммит назначения, привязанный к digest. Проверьте прежний результат до принятия его основой. Импорт сверяет SHA-256 с неактивным источником, заявленные файлы и суммы, параметры Links Notation и вложений с доступными данными. У разбитого транскрипта проверяются последовательность частей, размер, сумма и запрошенная копия Links Notation каждой части. Для каждого вложения Claude нужен совпавший хеш источника и проверенный файл или части. План считает пропавшие и изменённые данные, непроверенные файлы, неоднозначные правила и остаточные литералы и показывает до `--limit` непроверенных путей. Такие ревизии можно экспортировать заново в заданных пределах. Другие параметры Links Notation, вложений или литералов образуют отдельную ревизию. Ограничивайте импорт через `--limit` и повторяйте пакет до исчерпания допустимых записей.

Применение добавляет только маркеры ревизий обычным коммитом в закрытой ветке. При изменении плана или цели повторите просмотр. Проверьте и примените первый добавочный пакет через `archive-publish --private` до запуска планировщика. Сохраняйте архив закрытым, поскольку история остаётся. Для отката остановите планировщик и отмените коммит импорта в этой ветке. Оставьте старый README как исходную опись. Обновляйте сводку из локального клона, направляя Markdown в отдельный файл.

```bash
hive-manager archive-overview ./session-archive --legacy-readme ./legacy-archive-readme.md > ./source-overview.md
```

Сводка сохраняет столбцы и ссылки прежней таблицы, добавляя число и размеры источников из опубликованных манифестов. Каждая ревизия считается один раз, включая многочастные. Итог с округлёнными старыми объёмами приблизителен. Для следующих запусков сохраняйте исходный README как основу.

<a name="backup-and-restore"></a>

## Резервное копирование и восстановление

Для согласованного снимка сначала остановите экземпляр. Для копирования нужны права чтения состояния. Файлы могут принадлежать пользователю контейнера.

```bash
hive-manager deploy --profile ./production.conf backup --output ./hive-state.tar.gz
hive-manager deploy --state-dir ./restored-state restore --input ./hive-state.tar.gz

( umask 077; hive-manager --host hive-production deploy --profile ./hive/production.conf backup --output - > hive-state.tar.gz )
hive-manager --host replacement deploy --state-dir ./restored-state restore < hive-state.tar.gz
```

Копия — закрытый архив каталога состояния. Помещайте включаемую конфигурацию в этот каталог, а отдельные файлы и тома Docker сохраняйте отдельно. В каталог входят Claude, Codex, навыки агентов, Git, GitHub CLI, сеансы Hive Mind, записи и журналы start-command. Архив может содержать учётные данные. Восстановите доверенный архив в новый каталог и проверьте доступ `box` перед применением профиля.

<a name="reviewed-private-bundles"></a>

### Проверяемые закрытые комплекты

Используйте проверяемый комплект для данных провайдеров и дополнительных источников. Установите менеджер с этой поддержкой и Python 3.10 или новее на каждом хосте команд. Остановите развёртывание и другие процессы записи в общие источники. Копирование использует Docker CLI цели для проверки и чтения выбранных путей. Восстановление возможно автономно с Python и GNU coreutils.

- `--provider claude` выбирает имеющиеся `claude/` и `claude.json`. `--provider codex` выбирает `codex/`. Повторите параметр для выбора обоих.
- `--state` включает управляемое состояние из `agents`, `gh`, `git`, `hive`, `start-command` и `start-logs`, кроме данных провайдеров. Прочие элементы верхнего уровня исключаются.
- `--path NAME=/absolute/path` выбирает дополнительный файл или каталог хоста вне состояния. Используйте для отдельной конфигурации или проверенного пути.
- `--mount NAME=/container/path` выбирает монтирование или том по точному пути назначения. Для другого остановленного контейнера используйте `NAME=CONTAINER:/container/path`. Вложенные монтирования выбирайте отдельно. Пересечение с каталогом состояния относится к состоянию или провайдеру.
- `--legacy NAME=CONTAINER:/absolute/path` выбирает добавленный или изменённый файл или каталог записываемого слоя остановленного контейнера. Пути монтирований Docker исключаются.

План фиксирует пути, владельцев и права, идентичность контейнеров, привязки и исключения. Перед чтением данных план вычисляется заново. Квитанция также содержит пропущенные символьные ссылки, специальные файлы, вложенные точки хоста и ссылки Docker-архива. Храните план, комплект и квитанцию закрыто.

```bash
umask 077
set -o noclobber
hive-manager --host hive-production deploy --profile ./hive/production.conf backup --plan \
  --provider claude --mount settings=/run/operator-settings \
  --legacy old-codex=legacy-bot:/home/box/.codex > backup-plan.json
# Review backup-plan.json, then stream the bundle to operator-owned storage.
hive-manager --host hive-production deploy --profile ./hive/production.conf backup \
  --plan-file - --output - < backup-plan.json > hive-private.bundle
hive-manager --host replacement deploy --state-dir ./restored-backup restore \
  --bundle --input - < hive-private.bundle
```

Передайте локальные пути вместо `--plan-file -`, `--output -` или `--input -` для чтения и записи на целевом хосте. Для потока SSH используйте stdin и stdout без TTY. Именованный комплект создаётся с правами `0600` и не перезаписывает файл. Для stdout ограничьте права на принимающей стороне и проверьте код выхода SSH.

Перед созданием нового каталога проверяются SHA-256 файлов и метаданные по манифесту. Данные провайдеров и общее состояние идут в `state/`, дополнительные источники в `additional/`, закрытая квитанция в `MANIFEST.json`. Каталоги имеют `0700`, файлы — `0600`, имеющееся разрешение исполнения владельца сохраняется. По умолчанию владелец — восстанавливающий пользователь. С правами можно задать нового владельца через `--owner UID:GID`. Проверьте квитанцию и укажите восстановленный `state/` в профиле замены. Явно подключите дополнительные источники после проверки.

Комплект может содержать учётные данные, транскрипты и конфигурацию. Развёртывание определяет назначение, шифрование, ключи, хранение и расписание. Используйте закрытое хранилище или передавайте через выбранное аутентифицированное шифрование. Для публичного экспорта транскриптов используйте команды архива сеансов и проверьте очистку.

<a name="telegram-mtproto-proxy"></a>

## Прокси Telegram MTProto

Прокси может работать отдельно от бота. `apply` создаёт или запускает управляемый классический прокси. `deploy --adopt proxy --proxy-name NAME apply` пересоздаёт старый прокси с меткой владельца. Из классического монтирования `/data` читается ключ. Также можно передать закрытый `--secret-file`. Он должен совпадать с ключом монтирования и сохранённым ключом менеджера. Старый контейнер и настройки сохраняются для отката.

```bash
hive-manager --host hive-production deploy proxy --port 8443 apply
hive-manager --host hive-production deploy proxy --port 8443 verify
hive-manager deploy proxy --port 8443 --public-host proxy.example.net connect
```

`verify` проверяет состояние, привязку и TCP до дата-центров Telegram из сетевого пространства контейнера. Запускайте на Linux-хосте с правами входа в пространство Docker. Ошибка соединения — `unreachable`, отсутствующее или недоступное пространство либо удалённый endpoint — `unavailable`. Оба исхода дают ошибку проверки. `connect` проверяет общий TCP-доступ со стороны клиента.

Запишите образ, перезапуск, воркеры, привязки и SHA-256 ключа через `snapshot`. `--check-egress` и `--check-mss` добавляют сетевую проверку и правила IPv4 TCPMSS. С `--secret-file` сравнение читает старый ключ по месту на хосте Docker. `compare` принимает базовый файл на цели или `-` для stdin через SSH.

```bash
proxy=(hive-manager --host hive-production deploy proxy --port 8443 --proxy-name mtproxy-classic-8443)
observations=(--secret-file /root/.hive-mtproxy-classic-8443/secret --check-egress --check-mss)
"${proxy[@]}" "${observations[@]}" snapshot > proxy.baseline
"${proxy[@]}" "${observations[@]}" compare - < proxy.baseline
```

На нужной клиентской сети выполните `proxy-test` с авторизованным Telegram StringSession и закрытыми данными API. Проверяется отправка и получение текста в «Избранном», тестовые сообщения удаляются. `--media` добавляет побайтовую проверку документа. `--roundtrip-photo` загружает детерминированное изображение 128 × 128. `--photo FILE` принимает JPEG или PNG до 256 КиБ. В обоих случаях сравниваются размеры и пиксели с допуском на сжатие. Для сравнения без прокси используйте `--direct`.

```bash
hive-manager proxy-test --credentials ./telegram-api.json --session-file ./telegram.session \
  --proxy-host proxy.example.net --proxy-port 8443 --secret-file ./mtproxy.secret \
  --media --roundtrip-photo
```

<a name="compare-routes-on-the-same-client-network"></a>

### Сравнение маршрутов в одной клиентской сети

`--matrix routes.json` последовательно запускает выбранные проверки существующих маршрутов. Храните файлы секретов, включая ключ FakeTLS при наличии, относительно матрицы. Если порт общий, активируйте соответствующего кандидата и проверяйте по одной записи через `--route NAME`.

```json
[
  { "name": "direct", "direct": true },
  { "name": "baseline", "host": "proxy.example.net", "port": 8443, "secretFile": "baseline.secret" },
  { "name": "candidate", "host": "proxy.example.net", "port": 8443, "secretFile": "candidate.secret" }
]
```

Сначала выполните базовую проверку клиента. Для управляемого классического прокси `proxy update` активирует новый образ или параметры воркеров и сохраняет предыдущий. Для других вариантов, например FakeTLS, создайте остановленного кандидата с `docker create`, `--restart unless-stopped`, своим проверенным конфигом и прежним портом хоста на TCP 443. Сверьте ID контейнеров и образов и привязки. Во всём развёртывании используйте ту же цель, имя развёртывания, состояние, порт и имя прокси.

```bash
rollout=(hive-manager --host hive-production deploy --adopt proxy --port 8443 --proxy-name mtproxy-classic-8443)
trial=(--candidate staged-faketls)
"${rollout[@]}" "${trial[@]}" trial-plan > trial.plan
cat trial.plan
"${rollout[@]}" "${trial[@]}" trial - < trial.plan
```

Проверьте кандидата с теми же аккаунтом, сетью и параметрами медиа. Сохраните каждый JSON `proxy-test`. Для численных разностей используйте одинаковое название маршрута. Через `"${rollout[@]}" rollback` верните предыдущий контейнер и его прежнее состояние, а кандидату — его имя для нового теста. После прерывания активации используйте ту же команду. После проверок текста, документов и фото удалите прежний контейнер через `"${rollout[@]}" accept`. При последующих тестах сохраните локальные каталоги и образ.

<a name="capture-and-compare-tcp-and-application-results"></a>

### Захват и сравнение TCP и результатов приложения

Снимите ограниченные классические pcap на обоих внешних интерфейсах в одно окно. `proxy-pcap` считает байты полезной нагрузки, повторы, дубли ACK, сбросы и разрывы ACK по направлениям. Сопоставимые потоки содержат данные и ACK другой стороны. Offload и потеря захвата влияют на измерения. Приложите JSON `proxy-test` через `--probe`, чтобы рядом со счётчиками записать результат приложения. `--compare` сравнивает два отчёта или два отдельных результата.

```bash
( umask 077; hive-manager --host hive-production deploy proxy --port 8443 --interface eth0 --seconds 15 --client-ip 192.0.2.12 capture > server.pcap )
hive-manager proxy-pcap --port 8443 --probe candidate-probe.json client.pcap server.pcap > candidate.json
hive-manager proxy-pcap --compare baseline.json candidate.json
```

<a name="stop-or-remove-legacy-proxy-resources"></a>

### Остановка или удаление ресурсов старого прокси

Для известных неуправляемых контейнеров выполните `proxy inventory`, включая `mtproxy`, `mtproxy-classic`, `mtproxy-classic-old`, `mtproxy-classic-PORT` и `mtproxy-classic-PORT-old`. На хосте Docker с доступом к systemd и iptables добавьте `--legacy-mss` для проверки исходного `mtproxy-mss.service` и его правил. Выбор крюка MSS включает весь unit и правила его портов и значения MSS. Проверьте все ресурсы плана.

```bash
cleanup=(hive-manager --host hive-production deploy proxy)
"${cleanup[@]}" --legacy-mss inventory
"${cleanup[@]}" --select mtproxy --select mtproxy-classic-8443-old --legacy-mss cleanup-plan stop > cleanup.json
cat cleanup.json
hive-manager --host hive-production deploy --adopt proxy cleanup - < cleanup.json
```

`cleanup-plan stop` сохраняет контейнеры, отключает старый hook MSS и сохраняет его файлы. `cleanup-plan remove` удаляет эти контейнеры и выбранные файлы hook. Оба действия сохраняют образы, настройки и ключи. Применение отклоняет устаревшие планы и проверяет Docker и MSS. После частичного сбоя составьте новый план. Для возврата после временной остановки запустите сохранённые контейнеры и при необходимости снова включите проверенную службу MSS.

Для управляемого ограничения IPv4 команда `proxy --port 8443 --mss 1200 mss-unit` создаёт unit systemd. Правила сопоставляют Docker DNAT по исходному опубликованному порту в обоих направлениях.

<a name="compose-and-helm"></a>

## Compose и Helm

Существующие стеки Compose и релизы Helm могут использовать тот же транспорт SSH и точку входа менеджера.

```bash
hive-manager --host hive-production deploy compose --env-file ./hive/stack.env -f ./hive/compose.yml up -d
hive-manager --host cluster-admin deploy helm list --all-namespaces
```

Команды используют файлы Docker Compose и конфигурацию Kubernetes цели. Варианты описаны в [руководстве Docker](../DOCKER.ru.md) и [установке Helm](../../README.ru.md#helm-installation-kubernetes-experimental).
