[![npm](https://img.shields.io/npm/v/@link-assistant/hive-mind.svg)](https://npmjs.com/@link-assistant/hive-mind)
[![License](https://img.shields.io/badge/license-Unlicense-blue.svg)](https://github.com/link-assistant/hive-mind/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/link-assistant/hive-mind?style=social)](https://github.com/link-assistant/hive-mind/stargazers)

[![Open in Gitpod](https://img.shields.io/badge/Gitpod-ready--to--code-f29718?logo=gitpod)](https://gitpod.io/#https://github.com/link-assistant/hive-mind)
[![Open in GitHub Codespaces](https://img.shields.io/badge/GitHub%20Codespaces-Open-181717?logo=github)](https://github.com/codespaces/new?hide_repo_select=true&ref=main&repo=link-assistant/hive-mind)

# Hive Mind 🧠 (languages: [en](README.md) • [zh](README.zh.md) • [hi](README.hi.md) • ru)

**Главный ИИ, управляющий роем ИИ.** Оркестрирующий ИИ, который управляет другими ИИ. HIVE MIND. SWARM MIND. В `solve`, `hive`, Telegram и X можно использовать прямые ссылки на GitHub, GitLab и Bitbucket. В [руководстве по Git-хостингам](docs/GIT-HOSTING.ru.md) описаны авторизация и особенности каждой платформы, приведены примеры.

Также возможно подключить этот ИИ к коллективному человеческому интеллекту — система умеет общаться с людьми для уточнения требований, получения экспертных знаний и обратной связи.

[![Universal Problem Solving Algorithm](https://github.com/user-attachments/assets/1d91e911-9ba4-456e-a00a-14cdd60d9a0a)](https://github.com/konard/problem-solving)

Вдохновлено проектом [konard/problem-solving](https://github.com/konard/problem-solving)

## Зачем нужен Hive Mind?

**Hive Mind — наиболее автономный, облачно-ориентированный ИИ-решатель задач, который устраняет необходимость постоянного контроля со стороны разработчика, сохраняя при этом человеческий надзор над критически важными решениями.**

Hive Mind — это **универсальный ИИ** (мини-AGI), способный работать над широким спектром задач, а не только над программированием. Практически всё, что можно сделать с файлами в репозитории, поддаётся автоматизации.

| Возможность                              | Что это означает для вас                                                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Без постоянного контроля**             | Полный автономный режим с правами sudo. ИИ обладает творческой свободой, как настоящий программист.                                                                                              |
| **Изоляция в облаке**                    | Работает на выделенных виртуальных машинах или в Docker. Легко восстановить в случае поломки.                                                                                                    |
| **Полный доступ к интернету + Sudo**     | ИИ может устанавливать пакеты, получать документацию и настраивать систему по мере необходимости.                                                                                                |
| **Предустановленный инструментарий**     | Более 25 ГБ готово к работе: 10 языковых сред выполнения, 2 средства доказательства теорем, инструменты сборки. ИИ может установить дополнительные, если это нужно для решения задачи.           |
| **Эффективность токенов**                | Рутинные задачи автоматизированы в коде, поэтому токены ИИ сосредоточены на творческом решении проблем.                                                                                          |
| **Свобода времени**                      | То, что раньше занимало у людей 2–8 часов, ИИ выполняет за 20–60 минут (среднее время рабочей сессии). Возможно массовое выполнение задач в репозитории. «Код пишется, пока вы спите».           |
| **Масштабирование с оркестрацией**       | Параллельные воркеры ощущаются как команда разработчиков. Свяжите Claude MAX и ChatGPT Pro (по $200 каждый), чтобы получить два независимых почти безлимитных бюджета.                           |
| **Контроль со стороны человека**         | ИИ создаёт черновые PR — вы решаете, что вливать. Контроль качества там, где это важно.                                                                                                          |
| **Программирование с любого устройства** | Управляйте ИИ с любого устройства через `/solve` и `/hive` посредством Telegram-бота. ПК, IDE или ноутбук не нужны.                                                                              |
| **100% открытый исходный код**           | Лицензия Unlicense (общественное достояние). Полная прозрачность, без привязки к поставщику, без ограничений на изменение, ребрендинг, перепродажу и так далее. Не нужно даже упоминать авторов. |

**Стоимость**: Hive Mind поддерживает две подписки по $200 в месяц как полнофункциональные почти «безлимитные» варианты:

| Подписка                                                          | Используется с `--tool` | Модель по умолчанию | Лучше всего подходит для                                   |
| ----------------------------------------------------------------- | ----------------------- | ------------------- | ---------------------------------------------------------- |
| **Anthropic Claude MAX** (~$200 в месяц, часто скидка 50% = $400) | `claude`                | Opus                | Максимальная креативность и сильное общее кодовое мышление |
| **OpenAI ChatGPT Pro** ($200 в месяц, включает Codex)             | `codex` (по умолчанию)  | Astra               | Надёжные детерминированные рефакторинги и быстрые итерации |

Оба инструмента можно сочетать в одном hive. Воркеры могут параллельно запускать разные инструменты, а `/claude` или `/solve --tool claude` направляет задачи в Claude MAX, тогда как маршрут по умолчанию идёт в ChatGPT Pro. Выбирать только один вариант не требуется: любой одной подписки достаточно для работы, а использование обеих открывает режим параллелизма по инструментам/моделям (#1474).

Hive Mind также поддерживает Google Antigravity CLI через `--tool antigravity`. В образы Docker входит `agy`. Задайте `GEMINI_API_KEY` для воркеров Docker или запустите `agy` на локальном воркере для входа в аккаунт. Команда `hive-models --tool antigravity` выводит список доступных моделей, а `solve --tool antigravity --resume <session-id> <github-url>` возобновляет сеанс. [Настройка и проверка Antigravity](./docs/case-studies/issue-4243/README.md).

Hive Mind обладает высоким уровнем творчества, неотличимым от среднего программиста. Он задаёт вопросы, если требования неясны, и вы можете уточнять их на ходу через комментарии к PR.

Отправка отчётов об ошибках в Sentry по умолчанию отключена. Для диагностики её можно включить в [настройках Sentry](./docs/CONFIGURATION.ru.md#9-отслеживание-ошибок-sentry).

Видение проекта и примеры пользовательских сценариев см. в [docs/VISION.ru.md](./docs/VISION.ru.md). Подробные возможности и сравнения см. в [docs/FEATURES.ru.md](./docs/FEATURES.ru.md) и [docs/COMPARISON.ru.md](./docs/COMPARISON.ru.md).

[Продажи и перепродажа](./docs/SALES.ru.md) · [Дорожная карта](./docs/ROADMAP.ru.md) · [Черновики краудфандинговых кампаний](./docs/CROWDFUNDING.ru.md)

## ⚠️ ПРЕДУПРЕЖДЕНИЕ

Запускать это программное обеспечение на вашей рабочей машине НЕБЕЗОПАСНО.

Рекомендуется использовать Docker для установки (как локально, так и на серверах). Смотрите раздел [Установка через Docker](#использование-docker) ниже.

Это программное обеспечение запускает поддерживаемые ИИ-инструменты, такие как Claude Code и Codex, в полностью автономном режиме, а значит, они могут выполнять любые команды по своему усмотрению.

Это может привести к непредвиденным побочным эффектам.

Также существует известная проблема утечки дискового пространства. Убедитесь, что вы в состоянии переустановить виртуальную машину для освобождения места и/или устранения любых повреждений.

### ⚠️ КРИТИЧЕСКИ ВАЖНО: Безопасность токенов и конфиденциальных данных

**ЭТО ПРОГРАММНОЕ ОБЕСПЕЧЕНИЕ НЕ МОЖЕТ ГАРАНТИРОВАТЬ БЕЗОПАСНОСТЬ ВАШИХ ТОКЕНОВ ИЛИ ДРУГИХ КОНФИДЕНЦИАЛЬНЫХ ДАННЫХ НА ВИРТУАЛЬНОЙ МАШИНЕ.**

Существует бесконечное множество способов извлечь токены с виртуальной машины, подключённой к интернету. Это включает, но не ограничивается:

- **Токены Claude MAX** и/или **токены ChatGPT Pro (Codex)** — необходимы для работы ИИ; можно запускать с любым из них или с обоими
- **Токены GitHub** — необходимы для доступа к репозиториям
- **API-ключи и учётные данные** — любые конфиденциальные данные в системе

**ВАЖНЫЕ СООБРАЖЕНИЯ ПО БЕЗОПАСНОСТИ:**

- Запуск на рабочей машине разработчика **АБСОЛЮТНО НЕБЕЗОПАСЕН**
- Запуск на виртуальной машине **МЕНЕЕ НЕБЕЗОПАСЕН**, но всё ещё несёт риски
- Даже если данные вашей рабочей машины не подвергаются прямому воздействию, виртуальная машина всё равно содержит конфиденциальные токены
- Любой токен, хранящийся в системе, подключённой к интернету, потенциально может быть скомпрометирован

**ИСПОЛЬЗУЙТЕ ЭТО ПРОГРАММНОЕ ОБЕСПЕЧЕНИЕ ИСКЛЮЧИТЕЛЬНО НА СВОЙ СТРАХ И РИСК.**

Мы настоятельно рекомендуем:

- Использовать выделенные изолированные виртуальные машины
- Регулярно ротировать токены
- Отслеживать использование токенов на предмет подозрительной активности
- Никогда не использовать производственные токены или учётные данные
- Быть готовыми отозвать и заменить все токены, используемые в этой системе

Hive Mind скрывает распознанные учётные данные в обслуживаемых им путях вывода терминала, журналов, телеметрии, загрузок и публикаций GitHub. При сбое сканера публикация блокируется, однако это не мешает автономному инструменту использовать посторонний канал утечки. Соглашение о маскировании, поддерживаемые форматы, процесс сопровождения и рекомендации по реагированию на инциденты приведены в разделе [Санитизация учётных данных](./docs/CREDENTIAL-SANITIZATION.ru.md).

По умолчанию задачи, изолированные в Docker, получают учётные данные Claude/Codex оператора. `--use-router` их не передаёт и вместо этого направляет трафик модели через sidecar `hive-mind-router`, выдавая каждой задаче собственный ограниченный токен и собственный журнал запросов — см. [Изоляция через роутер](./docs/ROUTER.ru.md) (экспериментально) и [Сбор журналов](./docs/COLLECTING-LOGS.ru.md). Необязательные фиксированные или заданные относительно хоста ограничения CPU, ОЗУ и writable layer описаны в разделе [Ограничения ресурсов Docker-задач](./docs/DOCKER.ru.md#ограничения-ресурсов-docker-задач).

Минимальные системные требования для запуска `hive.mjs`:

```
1 ядро CPU
1 ГБ ОЗУ
> 4 ГБ SWAP
50 ГБ дискового пространства
```

## 🚀 Быстрый старт

### Глобальная установка

#### С помощью Bun (рекомендуется)

```bash
bun install -g @link-assistant/hive-mind
```

#### С помощью Node.js

```bash
npm install -g @link-assistant/hive-mind
```

### Установка Docker

Если у вас ещё не установлен Docker, выполните следующие шаги для установки Docker Engine на Ubuntu:

```bash
# Install prerequisites
sudo apt update
sudo apt install ca-certificates curl

# Add Docker's official GPG key
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# Add Docker repository
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOF

# Install Docker
sudo apt update
sudo apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Verify installation
sudo docker run hello-world
```

**Для других операционных систем** или подробных инструкций см. [официальную документацию Docker](https://docs.docker.com/engine/install/).

<a name="using-docker"></a>

### Использование Docker

Запустите [Hive Mind Manager](./docs/deployment/hive-manager.ru.md) на хосте с Docker. Если пакет уже установлен, начните с команды развёртывания.

```bash
mkdir -p "$HOME/.local/bin" && curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh -o "$HOME/.local/bin/hive-manager" && chmod +x "$HOME/.local/bin/hive-manager" && export PATH="$HOME/.local/bin:$PATH"
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

Откройте показанные ссылки в браузере на своей машине. Вставьте код авторизации Claude в запущенную команду. Введите код Codex в браузере, а код GitHub — на [странице активации GitHub](https://github.com/login/device). Войдите в нужные сервисы. См. [удалённое развёртывание](./docs/deployment/hive-manager.ru.md#profiles-and-remote-use) и [ручные команды Docker и входа](./docs/deployment/hive-manager-manual.ru.md). По умолчанию очередью управляет Telegram. Флаг `--use-orchestrator` запускает локальный вспомогательный контейнер, а `HIVE_MIND_MASTER=orchestrator` делает API основным процессом. См. [управление очередью](docs/ORCHESTRATOR.ru.md).

```bash
# Выполните команду в экземпляре
hive-manager deploy exec -- solve https://github.com/owner/repo/issues/123

# Запустите бот Telegram с приватным файлом переменных окружения
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

Перед запуском `codex exec` Hive Mind ищет явные требования к плагинам и Agent Skills в issue и его комментариях. Нужный провайдер устанавливается в `/home/box/.codex/hive-mind/repositories/<owner>/<repo>`, поэтому конфигурация переживает перезапуски, но не влияет на другие репозитории. С [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190) Docker-изолированные задачи получают только файл учётных данных и каталоги сессий, а не весь каталог `.codex`/`.claude` или `/home/box/.agents`; глобальная конфигурация при каждом запуске проверяется и по умолчанию очищается до минимального профиля (`--no-agent-config-auto-repair` отключает исправление; оставшиеся замечания аудита блокируют запуск); если capability недоступна, preflight до запуска ИИ-сессии сообщает точный идентификатор и команду исправления.

**Преимущества Docker:**

- ✅ Предварительно настроенная среда Ubuntu 24.04
- ✅ Все зависимости предустановлены
- ✅ Изолирован от хост-системы
- ✅ Легко запускать несколько экземпляров с разными аккаунтами GitHub
- ✅ Единообразная среда на разных машинах

См. [docs/DOCKER.ru.md](./docs/DOCKER.ru.md) для расширенного использования Docker.

#### Остановка и удаление контейнера Docker

```bash
hive-manager deploy stop
hive-manager deploy status
hive-manager deploy disk
hive-manager deploy remove
```

<a name="helm-installation-kubernetes-experimental"></a>

### Установка через Helm (Kubernetes) (Экспериментально)

> ⚠️ **ЭКСПЕРИМЕНТАЛЬНО:** Метод установки через Helm/Kubernetes является экспериментальным и может быть нестабильным.
>
> Для более надёжной установки рекомендуем использовать [Docker](#использование-docker).
>
> См. [docs/HELM.ru.md](./docs/HELM.ru.md) для полных инструкций по установке через Helm и параметров конфигурации.

### Установка на сервер Ubuntu 24.04 (Устарело)

> ⚠️ **УСТАРЕЛО:** Данный метод установки больше не рекомендуется.
>
> **Теперь мы рекомендуем использовать Docker для всех установок** — как на машинах разработчиков, так и на серверах.
> Docker обеспечивает лучшую изоляцию, более простое управление и единообразные среды.
>
> Пожалуйста, используйте [метод установки через Docker](#использование-docker) выше.
> Для развёртывания в Kubernetes см. раздел [Установка через Helm](#установка-через-helm-kubernetes-экспериментально).
>
> Устаревшие инструкции по установке на «голое железо» перенесены в [docs/UBUNTU-SERVER.ru.md](./docs/UBUNTU-SERVER.ru.md) для справки.

### Основные операции

```bash
# Solve using maximum power
solve https://github.com/Veronika89-lang/index.html/issues/1 --attach-logs --verbose --model opus --think max

# Solve GitHub issues automatically
solve https://github.com/owner/repo/issues/123 --model sonnet

# Solve issue with PR to custom branch (manual fork mode)
solve https://github.com/owner/repo/issues/123 --base-branch develop --fork

# Continue working on existing PR
solve https://github.com/owner/repo/pull/456 --model opus

# Solve every open issue of a repository with one pull request (repository mode)
solve https://github.com/owner/repo

# Resume from Claude session when limit is reached
solve https://github.com/owner/repo/issues/123 --resume session-id

# Start hive orchestration (monitor and solve issues automatically)
hive https://github.com/owner/repo --monitor-tag "help wanted" --concurrency 3

# Monitor all issues in organization
hive https://github.com/microsoft --all-issues --max-issues 10

# Run collaborative review process
review --repo owner/repo --pr 456

# Multiple AI reviewers for consensus
./reviewers-hive.mjs --agents 3 --consensus-threshold 0.8
```

## 📋 Основные компоненты

| Скрипт                                     | Назначение                      | Ключевые возможности                                                                |
| ------------------------------------------ | ------------------------------- | ----------------------------------------------------------------------------------- |
| `solve.mjs` (стабильный)                   | Решатель задач GitHub           | Автофорк, создание веток, генерация PR, возобновление сессий, поддержка форков      |
| `hive.mjs` (стабильный)                    | Оркестрация и мониторинг ИИ     | Мониторинг нескольких репозиториев, параллельные воркеры, управление очередью задач |
| `review.mjs` (альфа)                       | Автоматизация проверки кода     | Совместные проверки ИИ, автоматизированная обратная связь                           |
| `reviewers-hive.mjs` (альфа / эксперимент) | Управление командой проверяющих | Консенсус мультиагентов, назначение проверяющих                                     |
| `telegram-bot.mjs` (стабильный)            | Интерфейс Telegram-бота         | Удалённое выполнение команд, поддержка групповых чатов, диагностические инструменты |

## 🔧 Параметры solve

```bash
solve <issue-url> [options]
```

> **📦 Режим репозитория**: передайте URL репозитория вместо URL задачи — solve соберёт все открытые задачи этого репозитория (сначала самые старые), создаст одну сводную задачу, прикрепит к ней до 100 из них как нативные под-задачи GitHub (лимит GitHub для одной родительской задачи) и перечислит каждую, включая остальные, как обязательную ссылку закрытия, и будет решать её — так что один pull request сможет закрыть их все сразу. Режим также включает `--deep-analysis` и `--ensure-all-sub-issues-addressed`. Задачи, всё ещё прикреплённые к более ранней закрытой сводной задаче, переносятся в новую, а с `--auto-merge` pull request сливается только тогда, когда его описание закрывает каждую перечисленную задачу. Если открытых задач нет, CLI успешно завершается, ничего не создавая; Telegram сообщает об отсутствии работы напрямую, не запуская рабочий сеанс. Если открыта ровно одна задача, объединённая задача не создаётся: эта задача решается напрямую, как если бы был передан её URL (Telegram тоже показывает и запускает URL задачи). См. [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#solve-options).

> **Коды выхода**: `solve` возвращает 0, если запуск что-то сделал (коммит, отправка в репозиторий, изменение файла, комментарий или правка PR, включая возобновлённые сессии) или его pull request влит, и 5, если он завершился без изменений: причина описывается в комментарии к pull request, черновик остаётся черновиком, и 🎉 успех не сообщается ([#3211](https://github.com/link-assistant/hive-mind/issues/3211)). Любой другой ненулевой код означает ошибку. `hive` и Telegram-бот показывают код 5 как ⚠️ завершение без изменений, а не как ошибку; скрипты, которые вызывают `solve` напрямую и считают любой ненулевой код ошибкой, должны принимать 5, если запуск без изменений ожидаем, или задать `HIVE_MIND_SOLVE_NO_CHANGES_EXIT_CODE=0`, чтобы сохранить прежний код выхода.

**Наиболее часто используемые параметры:**

| Параметр        | Сокр. | Описание                                                                             | По умолчанию   |
| --------------- | ----- | ------------------------------------------------------------------------------------ | -------------- |
| `--model`       | `-m`  | Используемая модель ИИ (sonnet, opus, haiku)                                         | opus           |
| `--think`       |       | Уровень мышления (default, auto, minimum, off, low, medium, high, xhigh, ultra, max) | default        |
| `--base-branch` | `-b`  | Целевая ветка для PR                                                                 | (по умолчанию) |

**Другие полезные параметры:**

| Параметр                 | Сокр. | Описание                                                                  | По умолчанию |
| ------------------------ | ----- | ------------------------------------------------------------------------- | ------------ |
| `--tool`                 |       | Инструмент ИИ (claude, opencode, codex, agent, qwen, gemini, antigravity) | claude       |
| `--verbose`              | `-v`  | Включить подробное логирование                                            | false        |
| `--attach-logs`          |       | Прикрепить логи к PR (⚠️ может раскрыть конфиденциальные данные)          | false        |
| `--auto-init-repository` |       | Автоматически инициализировать пустые репозитории (создаёт README.md)     | false        |
| `--help`                 | `-h`  | Показать все доступные параметры                                          | -            |

Отдельный параметр Codex `model` сохраняет выбор Astra по умолчанию. Укажите `--model sol` для последней Sol или задайте версию явно. Пример оценки по публичным тарифам — `💰 Cost estimation: $7.789558 (public pricing)`.

> **📖 Полный список параметров**: см. [docs/CONFIGURATION.ru.md](./docs/CONFIGURATION.ru.md#solve-options), включая форкинг, автопродолжение, режим наблюдения и экспериментальные функции.

## 🔧 Параметры hive

```bash
hive <github-url> [options]
```

**Наиболее часто используемые параметры:**

| Параметр       | Сокр. | Описание                                                                             | По умолчанию |
| -------------- | ----- | ------------------------------------------------------------------------------------ | ------------ |
| `--model`      | `-m`  | Используемая модель ИИ (sonnet, opus, haiku)                                         | opus         |
| `--think`      |       | Уровень мышления (default, auto, minimum, off, low, medium, high, xhigh, ultra, max) | default      |
| `--all-issues` | `-a`  | Мониторинг всех задач (игнорировать метки)                                           | false        |
| `--once`       |       | Одиночный запуск (без непрерывного мониторинга)                                      | false        |

**Другие полезные параметры:**

| Параметр                 | Сокр. | Описание                                                                  | По умолчанию |
| ------------------------ | ----- | ------------------------------------------------------------------------- | ------------ |
| `--tool`                 |       | Инструмент ИИ (claude, opencode, codex, agent, qwen, gemini, antigravity) | claude       |
| `--concurrency`          | `-c`  | Количество параллельных воркеров                                          | 2            |
| `--skip-issues-with-prs` | `-s`  | Пропускать задачи с существующими PR                                      | false        |
| `--verbose`              | `-v`  | Включить подробное логирование                                            | false        |
| `--attach-logs`          |       | Прикреплять логи к PR (⚠️ может раскрыть конфиденциальные данные)         | false        |
| `--help`                 | `-h`  | Показать все доступные параметры                                          | -            |

> **📖 Полный список параметров**: см. [docs/CONFIGURATION.ru.md](./docs/CONFIGURATION.ru.md#hive-options), включая мониторинг проектов, интеграцию с YouTrack и экспериментальные функции.

С `--once` итоговый отчёт показывает найденные, обработанные, неудачные, пропущенные и ожидающие задачи, а также PR, из-за которых задачи пропущены. Код выхода 3 означает, что ни одна задача не обработана; 4 — часть задач обработана, но другие ещё ожидают; 1 — ошибка исполнителя или получения задач. Режим `--dry-run` возвращает 0. Успешное завершение исполнителя не означает, что PR влит.

`--skip-issues-with-prs` пропускает задачи с собственными открытыми PR. PR родительской задачи относится к родителю, даже если он ссылается на подзадачи. Родитель ждёт закрытия открытых подзадач; порядок зависимостей сохраняется и при работе с существующими PR. Если подходящих задач нет, Hive предлагает `--no-skip-issues-with-prs --auto-continue` для продолжения существующих черновиков. Telegram показывает запуски без обработки задач и частичные результаты как предупреждения; `--verbose` добавляет подробности получения задач в журнал.

## 🤖 Telegram-бот

Hive Mind включает интерфейс Telegram-бота (SwarmMindBot) для удалённого выполнения команд.

### 🚀 Тест-драйв

Хотите увидеть Hive Mind в действии? Запросите бесплатную демонстрацию или получите более быструю поддержку, написав разработчику напрямую в Telegram:

**[Написать @drakonard в Telegram](https://t.me/drakonard)**

Чтобы показать работу на реальной задаче GitHub, следуйте [сценарию демонстрации и приглашения](./docs/SALES.ru.md).

### Настройка

1. **Получить токен бота**
   - Напишите [@BotFather](https://t.me/BotFather) в Telegram
   - Создайте нового бота и получите токен
   - Добавьте бота в групповой чат и назначьте его администратором

2. **Настроить окружение**

   ```bash
   # Copy the example configuration
   cp .env.example .env

   # Edit and add your bot token
   echo "TELEGRAM_BOT_TOKEN=your_bot_token_here" >> .env

   # Optional: Restrict to specific chats
   # Get chat ID using /help command, then add:
   echo "TELEGRAM_ALLOWED_CHATS=123456789,987654321" >> .env
   ```

3. **Запустить бота**

   ```bash
   hive-telegram-bot
   ```

   **Рекомендуется: захват логов с помощью tee**

   При длительной работе бота рекомендуется сохранять логи в файл с помощью `tee`. Это позволит просмотреть логи позже, даже если буфер терминала переполнится:

   ```bash
   hive-telegram-bot 2>&1 | tee -a logs/bot-$(date +%Y%m%d).log
   ```

   Или создайте директорию для логов и запустите с автоматической ротацией:

   ```bash
   mkdir -p logs
   hive-telegram-bot 2>&1 | tee -a "logs/bot-$(date +%Y%m%d-%H%M%S).log"
   ```

   **Экспериментально: live terminal watch**

   ```bash
   hive-telegram-bot --auto-start-screen-watch-message
   ```

   Этот opt-in флаг запускает отдельное live terminal сообщение для публичных
   сессий `/solve`. Для приватных репозиториев или репозиториев с неизвестной
   видимостью watch-сообщение автоматически не запускается.

### Команды бота

Если в группе обнаружено несколько ботов Hive Mind, используйте адресные команды Telegram, например `/help@SwarmMindBot` или `/solve@SwarmMindBot <github-url>`. Если обнаружен только один бот Hive Mind, в группе работают оба формата команд.

Команда `/who@SwarmMindBot` показывает, что это бот Hive Mind, и сообщает его текущую версию. Hive Mind обнаруживает другие боты через `/who` и пробует адресную команду `/version` для старых версий. Для ботов с произвольными именами включите режим общения между ботами в @BotFather. Бот с включённым режимом может получать неадресные запросы, если он администратор группы или если у него отключён режим конфиденциальности групп. [Правила доставки Telegram](https://core.telegram.org/api/bots/bot-to-bot)

Hive Mind также распознаёт имена **Hive Mind** и **Swarm Mind** по списку администраторов, изменениям состава группы и авторам доступных сообщений. Для ботов, которых Telegram не показывает, задайте `TELEGRAM_HIVE_MIND_PEER_BOTS` (или `--peer-bots`) на участвующих ботах. Каждая пара в нотации Links содержит ID группы и числовой ID бота, например `((-1001234567890 987654321))`. Обновите всех участвующих ботов, чтобы адресные команды стали обязательными для всей группы.

Большинство операционных команд работают **только в групповых чатах** (не в
личных сообщениях боту). Команды, которые намеренно доставляют приватные
обновления, например `/terminal_watch`, также можно использовать в личных
сообщениях:

#### `/solve` — Решение задач GitHub

```
/solve <github-url> [options]

Examples:
/solve https://github.com/owner/repo/issues/123 --model sonnet
/solve https://github.com/owner/repo/issues/123 --model opus --think max

Aliases:
/do и /continue эквивалентны /solve
/claude эквивалентна /solve --tool claude
/codex эквивалентна /solve --tool codex
/opencode эквивалентна /solve --tool opencode
/agent эквивалентна /solve --tool agent
/qwen эквивалентна /solve --tool qwen
/gemini эквивалентна /solve --tool gemini
/antigravity и /agy эквивалентны /solve --tool antigravity

Tool alias examples:
/codex https://github.com/owner/repo/issues/123 --model gpt-5.5
/opencode https://github.com/owner/repo/issues/123 --model big-pickle
/agent https://github.com/owner/repo/issues/123 --model kilo/nemotron-3.5-lightning-free
/gemini https://github.com/owner/repo/issues/123 --model flash
/qwen https://github.com/owner/repo/issues/123 --model qwen3-coder-plus
/gemini https://github.com/owner/repo/issues/123 --model flash

Free Models (with --tool agent):
/solve https://github.com/owner/repo/issues/123 --tool agent --model kilo/nemotron-3.5-lightning-free

# Маршрутизация любого поддерживаемого агентного CLI через Formal AI
/solve https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
/solve https://github.com/owner/repo/issues/123 --tool claude --model formal-ai
```

Ответьте командой `/solve` (или любым псевдонимом, с опциями, например `/codex --think medium`) на сообщение со ссылками на задачи или pull request GitHub, чтобы запустить их. Одна ссылка запускается как обычно. Если ссылок несколько, каждая корректная ссылка запускается отдельной задачей, как если бы команда была отправлена для каждой ссылки: каждый запуск — ответ на ту же команду, по одному, со случайной паузой 10–15 секунд между двумя запусками. Ссылки, которые не удалось запустить (некорректные, не найденные, уже запущенные или в очереди, отклонённые очередью), перечисляются в одной сводке после запуска всех корректных ссылок. Команда может и сама перечислять несколько ссылок, например `/solve <url-1> <url-2> --model opus`.

> **📖 Руководство по бесплатным моделям**: см. [docs/FREE_MODELS.ru.md](./docs/FREE_MODELS.ru.md) для получения полной информации обо всех бесплатных моделях, включая провайдеры OpenCode Zen и Kilo Gateway.

> **📖 Живой список моделей**: запустите `hive-manager models` (или `/models` в Telegram), чтобы увидеть, какие модели доступны прямо сейчас, включая вышедшие уже после публикации этой установки. См. [docs/MODELS.ru.md](./docs/MODELS.ru.md).

#### `/after` и `/enqueue` — запуск задачи после другой задачи

```
/after <ссылка-задачи> [опции]                       (ответ на сообщение ожидаемой задачи)
/after <uuid|ожидаемая-ссылка> <ссылка-задачи> [опции]
/after [опции]                                       (ответ: запустить ту же ссылку ещё раз после неё)
/enqueue ...                                         (те же формы)
```

Обе команды запускают ровно одну задачу после завершения другой. Ожидаемая
задача находится так же, как в `/stop`, `/log` и `/watch`: UUID сессии или
ссылка на задачу/pull request в сообщении, на которое дан ответ, или в самой
команде. Всё остальное работает как в `/solve` (ссылка для запуска и её опции).

- `/after` запускает задачу только при **успешном** завершении ожидаемой задачи
  (запуск без изменений считается успехом). Если ожидаемая задача завершилась
  ошибкой, отменена или остановлена, ожидающая задача тоже завершается ошибкой.
- `/enqueue` запускает задачу после **любого** завершения ожидаемой задачи.

Ожидающая задача показывается в `/queue` в разделе «Ждут другие задачи», и её
можно остановить командой `/stop` до запуска.

**`--respect-blockers` (экспериментально, по умолчанию выключено).** Добавьте к
`/solve`, `/claude`, `/codex` или другой команде solve, чтобы учитывать связи
задачи в GitHub, как это делает `/hive`: открытые блокирующие задачи («blocked
by»), открытые подзадачи (подзадача блокирует родителя) и блокеры предков. Если
все открытые блокеры уже в очереди или выполняются, задача ждёт их, как с
`/after`. Если блокер не в очереди и не выполняется, задача не запускается.
`TELEGRAM_SOLVE_RESPECT_BLOCKERS=true` включает это для всех команд solve.
Команда с несколькими ссылками учитывает блокеры по умолчанию и сначала
запускает незаблокированные ссылки (`TELEGRAM_BATCH_RESPECT_BLOCKERS=false` или
`--no-respect-blockers` для одной команды отключают это).

#### `/hive` — Запуск оркестрации Hive

```
/hive <github-url> [options]

Examples:
/hive https://github.com/owner/repo
/hive https://github.com/owner/repo --all-issues --max-issues 10
/hive https://github.com/microsoft --all-issues --concurrency 3
```

#### `/merge` — Слияние готовых Pull Request

```
/merge <repository-url|issue-url|pull-request-url> [--auto-resolve]

Examples:
/merge https://github.com/owner/repo
/merge https://github.com/owner/repo/issues/123
/merge https://github.com/owner/repo/pull/456
```

Цель-репозиторий обрабатывает PR с меткой `ready` последовательно. Цели issue и
pull request обрабатывают только связанный или выбранный PR. Также можно ответить
командой `/merge` на сообщение с одной ссылкой на GitHub repository, issue или
pull request, например на предыдущую команду `/codex ...issues/123`.

Если целевой PR ещё не завершён, `/merge` ждёт, пока он станет mergeable, и затем
выполняет слияние. Пропуск конфликтов слияния по-прежнему работает с
`--auto-resolve`.

#### `/fix` — Автоматическое исправление CI/CD и зависимостей

```
/fix <github-repository-url> --ci-cd [options]
/fix <github-repository-url> --update-all-dependencies [options]

Examples:
/fix https://github.com/owner/repo --ci-cd
/fix owner/repo --ci-cd --tool codex --model gpt-5.5 --think max
/fix owner/repo --ci-cd --dry-run
/fix owner/repo --ci-cd --no-solve
/fix https://github.com/owner/repo --update-all-dependencies
/fix owner/repo --update-all-dependencies --dry-run
/fix owner/repo --update-all-dependencies --no-merge-dependabot-prs
/fix owner/repo --update-all-dependencies --dependabot-wait-timeout 60
```

`/fix --ci-cd` определяет языки целевого репозитория, анализирует последний коммит ветки по умолчанию и его
запуски CI/CD и автоматически создаёт issue для исправления CI/CD (используя стандартный промпт и шаблоны из
[`docs/CI-CD-BEST-PRACTICES.md`](docs/CI-CD-BEST-PRACTICES.md), отсортированные по обнаруженным языкам). Затем
он передаёт issue в `/solve --development-log --deep-analysis --auto-merge`. Любая опция, которую `/fix` не
использует сам (например, `--tool`, `--model`, `--think`), передаётся в `/solve`. Используйте `--dry-run`,
чтобы предварительно просмотреть issue без его создания, или `--no-solve`, чтобы создать issue без запуска
`/solve`. Подробнее см.
[Автоматическое исправление CI/CD](docs/CI-CD-BEST-PRACTICES.md#automatic-cicd-remediation).

`/fix --update-all-dependencies` выполняет тот же процесс для зависимостей. Он определяет языки
репозитория _и_ каждый манифест зависимостей, закоммиченный в ветку по умолчанию, сопоставляет оба сигнала
с пакетными экосистемами и создаёт issue типа `Task` (с меткой `dependencies`), где перечислены каждая
экосистема, найденные манифесты, lock-файлы для перегенерации и команда, которая действительно пересекает
там мажорные версии. Затем он передаёт issue в
`/solve --development-log --deep-analysis --auto-merge --update-all-dependencies`. Подробнее см.
[Автоматическое обновление зависимостей](docs/DEPENDENCY-UPDATE-BEST-PRACTICES.ru.md#автоматическое-обновление-зависимостей).
Перед анализом репозитория он сливает все открытые pull request от Dependabot, не дожидаясь CI/CD, а в issue просит исправить все ошибки, внесённые этими слияниями. С правом записи в Actions команда отменяет промежуточные запуски по событию push и восстанавливает CI/CD для последнего успешного слияния в каждой ветке, если последующие слияния не удались. Pull request, все обновления которого уже есть в основной ветке, закрывается как устаревший — независимо от того, есть ли в нём конфликт ([issue #3863](https://github.com/link-assistant/hive-mind/issues/3863), [issue #4061](https://github.com/link-assistant/hive-mind/issues/4061)). Остальные конфликтующие пересоздаются через `@dependabot recreate`; отстающий от основной ветки pull request, который не пропускает ruleset, перебазируется через `@dependabot rebase`; оба вливаются, когда проходят обязательные проверки. `--dependabot-wait-timeout <минуты>` (по умолчанию 30, `0` — не ждать) ограничивает это ожидание, а `--no-merge-dependabot-prs` отключает этот шаг ([issue #3413](https://github.com/link-assistant/hive-mind/issues/3413)).
За один запуск требуется ровно один режим: `/fix` без режима или сразу с двумя отклоняется.

Если полный процесс `/fix` недоступен, `/task --ci-cd <repository>` и
`/task --update-all-dependencies <repository>` выполняют только тот же этап
создания issue. Команды возвращают URL созданного issue; ответьте
`/solve --development-log --deep-analysis --auto-merge` (добавив
`--update-all-dependencies` для issue о зависимостях), чтобы продолжить обычным
процессом solve.

`--update-all-dependencies` включает `--report-dependencies-issues`: сообщать апстриму зависимостей об общей логике, дублировании кода, недостающих функциях и багах, требующих обходных решений. Локальные обходные решения можно сохранить, чтобы не блокировать pull request. Добавьте `--no-report-dependencies-issues` для отключения отчётов или используйте `--report-dependencies-issues` с `/solve` или `/hive` без обновления зависимостей.

#### `/organize` — Классифицировать открытые задачи

```text
/organize https://github.com/owner/repository
/organize https://github.com/owner/repository --dry-run
```

`/organize` проверяет все открытые задачи и применяет только существующие GitHub
Issue Types и метки. Команда не редактирует текст задач, не закрывает их, не
создаёт таксономию, не меняет код и не создаёт pull request. URL репозитория
можно передать ответом на сообщение; дополнительные указания размещаются с
новой строки. По умолчанию изменения применяются, а `--dry-run` даёт полный
предпросмотр без записи. Подробности: [Организация открытых задач](docs/ORGANIZE.ru.md).

#### `/limits` — Показать лимиты использования

```
/limits

Shows:
- CPU usage and load average
- RAM usage (used vs total)
- Disk space usage
- GitHub API rate limits
- Claude and ChatGPT subscription usage windows
- Non-zero Codex weekly limits and credits
- Solve queue status
```

**Область измерения ресурсов и запуск задач**

При запуске без контейнера измеряются ресурсы хоста. Для Docker запустите на хосте из каталога исходного кода следующую команду. Укажите доверенный каталог хоста, смонтированный в контейнере бота как `/home/box/.hive-mind`. Сборщику нужна запись, боту достаточно чтения. Настройте запуск при входе или в качестве службы.

`node src/host-metrics.mjs /path/to/state/host-metrics.json`

Для hive-manager путь на хосте по умолчанию — `~/.hive-mind/hive/host-metrics.json`. Если у бота задана `HIVE_MIND_STATE_DIR`, смонтируйте файл в этом каталоге. Укажите настройки ресурсов в файле окружения Docker или импортируйте их через `hive-manager import-lenv`. При ошибке записи сборщик повторяет попытку. Данные хоста действуют минуту после сбора. Если каталог Docker скрыт, предварительная проверка может использовать том состояния хоста. В Linux проверка памяти учитывает лимит cgroup и разделяемую память.

Сборщик атомарно обновляет файл каждые десять секунд. Для одного замера укажите `--once`, для диагностики — `--verbose`. При обновлении общего кеша очереди и `/limits` снимки старше минуты отклоняются.

- `HIVE_MIND_RESOURCE_SCOPE=auto` предпочитает данные хоста о CPU и памяти и предупреждает о переходе на Docker. Режим `host` при ошибке сообщает о недоступности, а `docker` измеряет ресурсы контейнера. Занятость CPU измеряется за полсекунды без учёта ожидания ввода-вывода в Linux. Docker использует время CPU из cgroup v2 и минимум из числа процессоров, квоты и размера доступного набора CPU. Средняя нагрузка хоста или виртуальной машины за пять минут и доля времени ожидания CPU за десять секунд (PSI, если доступна) служат для диагностики.
- Занятая память равна общей за вычетом доступной. Linux использует MemAvailable, macOS умножает сумму страниц free, inactive и speculative на размер страницы из vm_stat. Docker использует memory.max и memory.current за вычетом файлового кеша. Без лимита отображается память виртуальной машины или пространства имён.
- `HIVE_MIND_DISK_USAGE_MODE=full` по умолчанию измеряет том с данными хоста, на macOS это APFS Data. Заполнение вычисляется как в df до округления, занято / (занято + доступно). Доля доступного места равна доступному объёму, делённому на общий. Резерв включает метаданные или пространство других томов APFS.
- Режим `isolated` суммирует размеры образов, записываемых слоёв контейнеров, локальных томов и кеша сборки по сводке `docker system df`. Общие слои образов учитываются один раз. Для расчёта ёмкости добавляется доступное место хоста или видимого каталога данных Docker. Если данных хоста нет, бот предупреждает о переходе в этот режим. Если скрыт и каталог Docker, ёмкость недоступна.
- Стратегия `HIVE_MIND_DISK_STRATEGY=enqueue` при достижении `HIVE_MIND_DISK_THRESHOLD` приостанавливает запуск задач. С `dequeue-one-at-a-time` разрешена одна задача на все инструменты. Ниже `HIVE_MIND_MIN_DISK_SPACE_MB` (по умолчанию 10240 МиБ) все задачи ждут. Команда solve дополнительно проверяет `--min-disk-space`.

#### Управление задачами Docker

```text
/pause <ID сессии или URL задачи/PR GitHub> [--reason <причина>]
/unpause <ID сессии или URL задачи/PR GitHub>
/stop <UUID сессии или выполнения, URL репозитория, задачи или PR> [--force]
/resume <ID сессии или URL задачи/PR GitHub>
/status <ID сессии или URL задачи/PR GitHub>
/list
```

Бот сразу подтверждает запрос на остановку и сообщает результат по каждой доступной вам задаче. URL репозитория охватывает его задачи и PR. Запрос сохраняется на этапе запуска. Docker по умолчанию ждёт 3 секунды (`HIVE_MIND_STOP_TIMEOUT_SECONDS`, максимум 60). Флаг `--force` пропускает ожидание. Только `/hive` обходит общую очередь.

Автор задачи или владелец исходного чата может управлять задачей в её группе
или в личном чате с ботом. Укажите имя контейнера, UUID сессии или выполнения,
URL либо ответьте на сообщение задачи. `/list` и команды без цели показывают
ваши подходящие задачи Docker.

`/pause` замораживает контейнер и освобождает слот CPU. Процесс, память и файлы
сохраняются. `/unpause` продолжает тот же процесс. В `/queue` и `/limits`
приостановленные задачи показаны отдельно. Через час бот отправляет одно
уведомление. Ручные паузы Docker распознаются и после перезапуска бота.

`/stop` освобождает память и сохраняет файлы контейнера. `/resume` перезапускает
остановленную задачу в сохранённом рабочем каталоге с последней записанной
сессией ИИ. UUID выполнения сохраняется. Для возобновления нужен сохранённый
контейнер. Задачи с маршрутизатором или Formal AI sidecar пока не поддерживаются.

#### `/terminal_watch` — Live Session Log

```
/terminal_watch <uuid> [--size 120x25]

Examples:
/terminal_watch 4d934f71-4cdb-4b8c-b474-582116d12c12
/terminal_watch 4d934f71-4cdb-4b8c-b474-582116d12c12 --width 100 --height 20
```

Также можно ответить на сообщение сессии бота командой `/terminal_watch`. Команда
обновляет отдельное сообщение Telegram последними строками лога сессии,
полученного через `$ --status <uuid>`, и прикрепляет полный файл лога после
завершения сессии. Логи публичных репозиториев можно смотреть в чате; логи
приватных репозиториев или репозиториев с неизвестной видимостью доставляются
только личным сообщением.

#### `/help` — Получить справку и диагностическую информацию

```
/help

Shows:
- Chat ID (needed for TELEGRAM_ALLOWED_CHATS)
- Chat type
- Available commands
- Usage examples
```

### Возможности

- ✅ **Запуск из групповых чатов**: workflows `/solve` и `/hive` запускаются из авторизованных групповых чатов
- ✅ **Полная поддержка параметров**: все параметры командной строки работают в Telegram
- ✅ **Screen-сессии**: команды запускаются в отсоединённых screen-сессиях
- ✅ **Live Terminal Watch**: `/terminal_watch` и opt-in auto-start показывают live session logs
- ✅ **Ограничения по чатам**: опциональный белый список разрешённых ID чатов
- ✅ **Приватная проверка auth**: экспериментальные `/auth --status <gh|claude|codex>` и `/auth --login <gh|claude|codex>` для владельцев разрешённых чатов
- ✅ **Диагностические инструменты**: получение ID чата и информации о конфигурации

#### Live Terminal Watch

Если включить `--auto-start-screen-watch-message`, бот автоматически запускает
отдельное live terminal watch сообщение для публичных сессий `/solve`:

- **Manual Watch**: `/terminal_watch <uuid>` или ответ командой `/terminal_watch`
- **Real-time Updates**: смотрите live session log output во время выполнения команд
- **Auto-freeze**: сообщение замораживается после завершения команды
- **Log Attachment**: полные логи автоматически прикрепляются после завершения сессии
- **Security**: auto-start отключён для приватных репозиториев и репозиториев с неизвестной видимостью
- **Smart Updates**: обновляет сообщение только при реальных изменениях (rate-limited для защиты от API limits)

### Замечания по безопасности

- Работает только в групповых чатах, где бот является администратором
- Опциональное ограничение по ID чата через `TELEGRAM_ALLOWED_CHATS`
- Приватная `/auth` отключена, если `TELEGRAM_ALLOWED_CHATS` не задан, и
  доступна только владельцам перечисленных чатов
- Команды выполняются от имени системного пользователя, запустившего бота
- Настройте учётные данные используемых провайдеров для пользователя, от имени которого работает бот. [Вход без интерфейса агента](./docs/deployment/hive-manager.ru.md#headless-sign-in)

## 🏆 Лучшие практики

Hive Mind работает ещё лучше, когда в репозиториях есть надёжные CI/CD-пайплайны и чётко сформулированные требования к задачам. Смотрите:

- [BEST-PRACTICES.ru.md](./docs/BEST-PRACTICES.ru.md) — универсальные промпты, рекомендации по написанию задач, улучшение архитектуры и паттерны субагентов
- [CI-CD-BEST-PRACTICES.ru.md](./docs/CI-CD-BEST-PRACTICES.ru.md) — настройка CI/CD-пайплайнов, рекомендуемые шаблоны и стратегии применения
- [DEPENDENCY-UPDATE-BEST-PRACTICES.ru.md](./docs/DEPENDENCY-UPDATE-BEST-PRACTICES.ru.md) — обновление всех зависимостей всех экосистем и поддержание их актуальности

Ключевые преимущества правильного CI/CD:

- Решатели ИИ итерируют до тех пор, пока все проверки не пройдут
- Стабильное качество вне зависимости от состава команды (люди и/или ИИ)
- Ограничения на размер файлов обеспечивают читаемость кода как для ИИ, так и для людей

Готовые к использованию шаблоны доступны для JavaScript, Rust, Python, Go, C# и Java.

## 🏗️ Архитектура

Hive Mind работает на трёх уровнях:

1. **Уровень оркестрации** (`hive.mjs`) — координирует несколько агентов ИИ
2. **Уровень выполнения** (`solve.mjs`, `review.mjs`) — выполняет конкретные задачи
3. **Уровень взаимодействия с людьми** — обеспечивает сотрудничество между людьми и ИИ

### Потоки данных

#### Режим 1: Задача → Pull Request

```mermaid
sequenceDiagram
    participant H as Человек
    participant GH as GitHub
    participant AI as Агент ИИ
    participant HM as Hive Mind

    H->>GH: Создаёт задачу
    Note over H,GH: Основной ввод от человека

    GH->>HM: Задача доступна
    HM->>AI: Назначает задачу
    AI->>GH: Анализирует задачу
    AI->>AI: Разрабатывает решение
    AI->>GH: Создаёт черновой PR

    Note over H,GH: Точка принятия решения человеком
    GH->>H: Уведомляет о создании PR
    H->>GH: Проверяет PR

    alt Одобрить и влить
        H->>GH: Вливает PR
        GH->>HM: PR влит
    else Запросить изменения
        H->>GH: Добавляет комментарии
        Note over H,GH: Дополнительный ввод от человека
        GH->>HM: Комментарии добавлены
        HM->>AI: Обрабатывает обратную связь
        AI->>GH: Обновляет PR
    else Закрыть PR
        H->>GH: Закрывает PR
        GH->>HM: PR закрыт
    end
```

#### Режим 2: Pull Request → Комментарии

```mermaid
sequenceDiagram
    participant H as Человек
    participant GH as GitHub
    participant AI as Агент ИИ
    participant HM as Hive Mind

    Note over GH: Существующий PR
    H->>GH: Добавляет комментарий
    Note over H,GH: Основной ввод от человека

    GH->>HM: Новый комментарий доступен
    HM->>AI: Обрабатывает комментарий
    AI->>GH: Анализирует обратную связь
    AI->>AI: Обновляет решение
    AI->>GH: Отправляет изменения

    Note over H,GH: Точка принятия решения человеком
    GH->>H: Уведомляет об изменениях
    H->>GH: Проверяет обновления

    alt Одобрить и влить
        H->>GH: Вливает PR
        GH->>HM: PR влит
    else Нужно больше изменений
        H->>GH: Добавляет ещё комментарии
        Note over H,GH: Продолжение ввода от человека
        GH->>HM: Комментарии добавлены
    else Закрыть PR
        H->>GH: Закрывает PR
        GH->>HM: PR закрыт
    end
```

📖 **Исчерпывающую документацию по потокам данных, включая точки интеграции обратной связи от людей, см. в [docs/flow.ru.md](./docs/flow.ru.md)**

## 📊 Примеры использования

### Автоматическое решение задач

```bash
# Solve issue (automatically forks if no write access)
solve https://github.com/owner/repo/issues/123 --model opus

# Manual fork and solve issue (works for both public and private repos)
solve https://github.com/owner/repo/issues/123 --fork --model opus

# Continue work on existing PR
solve https://github.com/owner/repo/pull/456 --verbose

# Solve with detailed logging and solution attachment
solve https://github.com/owner/repo/issues/123 --verbose --attach-logs

# Dry run to see what would happen
solve https://github.com/owner/repo/issues/123 --dry-run
```

### Оркестрация нескольких репозиториев

```bash
# Monitor single repository with specific label
hive https://github.com/owner/repo --monitor-tag "bug" --concurrency 4

# Monitor all issues in an organization
hive https://github.com/microsoft --all-issues --max-issues 20 --once

# Monitor user repositories with high concurrency
hive https://github.com/username --all-issues --concurrency 8 --interval 120

# Skip issues that already have PRs
hive https://github.com/org/repo --skip-issues-with-prs --verbose

# Auto-cleanup temporary files
hive https://github.com/org/repo --auto-cleanup --concurrency 5
```

### Управление сессиями

```bash
# Resume when Claude hits limit
solve https://github.com/owner/repo/issues/123 --resume 657e6db1-6eb3-4a8d

# Continue session interactively in Claude Code
(cd /tmp/gh-issue-solver-123456789 && claude --resume session-id)
```

**Прерванные сессии перезапускаются автоматически.** В режиме `--on-session-kill=resume` (по умолчанию)
Hive Mind делает до пяти попыток перезапуска после нехватки памяти, переполнения диска или принудительного завершения.
Задайте лимит флагом `--session-kill-resume-attempts` или переменной `HIVE_MIND_SESSION_KILL_RESUME_ATTEMPTS`.
Флаг имеет приоритет. Чтобы отключить перезапуск, установите нулевой лимит или выберите `--on-session-kill=report`.
Если бэкенд изоляции поддерживает восстановление и версия `$` (`start-command`) не ниже 0.33.0,
сессия **возвращается в тот же контейнер**, сохраняя клон, кеши и незавершённую ветку.

**Перезапуск бота не бросает работу на полпути.** При старте Telegram-бот
сверяет собственный список выполняющихся запусков бэкенда изоляции
(`$ --resume-all`): к живым возвращается наблюдатель за завершением, а те, что
умерли без присмотра, финализируются и попадают в отчёт. Параметры
`--on-session-kill` и `--session-kill-resume-attempts` описаны в
[docs/CONFIGURATION.ru.md](./docs/CONFIGURATION.ru.md).

### Очистка диска

`hive-manager cleanup` освобождает место на диске, удаляя устаревшие временные каталоги/файлы
hive-mind (клоны для каждой задачи вида `/tmp/gh-issue-solver-*`, файлы
конфигурации MCP, каталоги загрузки логов и т. д.), при этом **сохраняя папки,
относящиеся к выполняющимся в данный момент задачам**, защищённые системные пути и
любой клон с незакоммиченными или неотправленными изменениями. Он обнаруживает
активные задачи по запущенным процессам и активным сессиям изоляции и сопоставляет
клоны с задачами по имени ветки, используя ту же логику, что и `solve`
(issue → `issue-{n}-{hex}`; PR → его разрешённая head-ветка).

```bash
# Предпросмотр: список сохраняемых и удаляемых папок (ничего не удаляет)
hive-manager cleanup --dry-run

# Реально удалить устаревшие временные файлы (сначала запросит подтверждение)
hive-manager cleanup

# Удалить без запроса подтверждения
hive-manager cleanup --force

# Учитывать также не-hive-mind временные записи (более агрессивно)
hive-manager cleanup --all --dry-run

# Разрешить удаление /tmp/start-command (по умолчанию сохраняется; хранит логи изоляции)
hive-manager cleanup --force-start-command

# Очистка Ubuntu / системы (кэши apt, логи journald, кэш npm)
hive-manager cleanup --system --sudo

# Сопоставить живые/зависшие agent PID с задачами hive/start-command
hive-manager cleanup --processes

# Отследить конкретный не-agent PID, например дочерний процесс браузера или shell
hive-manager cleanup --pid 94445

# Предпросмотр orphaned agents, которые можно остановить
hive-manager cleanup --kill-orphaned-agents --dry-run

# Остановить деревья orphaned agent процессов после просмотра предпросмотра
hive-manager cleanup --kill-orphaned-agents --force

# Отключить обнаружение активных задач (сохраняются только защищённые пути)
hive-manager cleanup --no-keep-active-tasks-folders --dry-run
```

Запустите `hive-manager cleanup --help`, чтобы увидеть полный список опций. Команда удобна для
режима dry-run и записывает лог `cleanup-*.log` с меткой времени при каждом запуске.
Диагностический вывод процессов скрывает распространённые формы token перед печатью
командных строк.

## 🔍 Мониторинг и логирование

Найдите команды возобновления в логах:

```bash
grep -E '\(cd /tmp/gh-issue-solver-[0-9]+ && claude --resume [0-9a-f-]{36}\)' hive-*.log
```

## 🔧 Конфигурация

**Аутентификация:**

Выполните `hive-manager auth github`, `hive-manager auth claude` или `hive-manager auth codex` от имени пользователя Hive Mind. [Удалённый вход и ручные команды](./docs/deployment/hive-manager.ru.md#headless-sign-in)

**Интеграция с OpenRouter:**

Используйте OpenRouter для доступа к 500+ моделям ИИ от 60+ провайдеров с одним API-ключом. См. [docs/OPENROUTER.ru.md](./docs/OPENROUTER.ru.md) для инструкций по настройке как для Claude Code CLI, так и для @link-assistant/agent.

**Переменные окружения и дополнительные параметры:**

Для исчерпывающей конфигурации, включая переменные окружения, тайм-ауты, лимиты повторных попыток, настройки Telegram-бота, интеграцию с YouTrack и все параметры CLI, см. [docs/CONFIGURATION.ru.md](./docs/CONFIGURATION.ru.md).

## 🐛 Сообщение об ошибках

### Ошибки Hive Mind

Если вы столкнулись с проблемами в **Hive Mind** (этом проекте), пожалуйста, сообщите о них на странице GitHub Issues:

- **Репозиторий**: https://github.com/link-assistant/hive-mind
- **Задачи**: https://github.com/link-assistant/hive-mind/issues

### Ошибки Claude Code CLI

Если вы столкнулись с проблемами в самом **Claude Code CLI** (например, ошибки команды `claude`, проблемы установки или ошибки CLI), пожалуйста, сообщите о них в официальный репозиторий Claude Code:

- **Репозиторий**: https://github.com/anthropics/claude-code
- **Задачи**: https://github.com/anthropics/claude-code/issues

## 🛡️ Контроль размера файлов

CI проверяет, что в README и поддерживаемых руководствах не больше 1 000 строк. Если документ достигает предела, вынесите подробные инструкции в отдельное руководство и добавьте ссылку.

## Диагностика сервера

Как проверить активные сессии и процессы задач, описано в [руководстве по эксплуатации](./docs/SERVER-OPERATIONS.ru.md#диагностика-сервера).

## Обслуживание

Работа с Screen, перезагрузка, очистка и восстановление описаны в [руководстве по обслуживанию](./docs/SERVER-OPERATIONS.ru.md#обслуживание).

## 📄 Лицензия

Лицензия Unlicense — см. [LICENSE](./LICENSE)

## 🤖 Участие в разработке

Этот проект использует разработку на основе ИИ. См. [CONTRIBUTING.ru.md](./docs/CONTRIBUTING.ru.md) для руководства по сотрудничеству людей и ИИ.

## Учётные данные для автоматизации GitHub

Автоматизация репозитория работает без настройки. Рабочие процессы выбирают GitHub App (переменная `AUTOMATION_APP_ID` и секрет `AUTOMATION_APP_PRIVATE_KEY`), затем единый необязательный `AUTOMATION_TOKEN`, затем встроенный токен GitHub. Для черновиков с токеном по умолчанию проверки запускаются на исходных ветках. Матрица Hello World и интеграционные тесты используют изолированные ветки без родителей; очистка удаляет созданные ими ресурсы. Права, проверки и отчёты о состоянии описаны в [документации черновиков Formal AI](docs/FORMAL-AI-DRAFTS.ru.md).
