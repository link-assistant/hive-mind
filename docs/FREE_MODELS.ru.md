# Поддержка бесплатных моделей в Hive-Mind (languages: [en](FREE_MODELS.md) • [zh](FREE_MODELS.zh.md) • [hi](FREE_MODELS.hi.md) • ru)

Этот документ содержит исчерпывающую информацию о бесплатных моделях, поддерживаемых hive-mind при использовании опции `--tool agent`.

> **Последнее обновление:** 6 декабря 2026 г.
> **Связанные материалы:**
>
> - [Agent CLI FREE_MODELS.md](https://github.com/link-assistant/agent/blob/main/FREE_MODELS.md) — Список бесплатных моделей upstream (канонический источник)
> - [Issue #2591](https://github.com/link-assistant/hive-mind/issues/2591) — Бесплатные модели сверены с живым каталогом OpenCode Zen (`https://opencode.ai/zen/v1/models`, 2026-10-10): добавлены новые бесплатные модели, `minimax-m2.5-free` и `grok-code` скрыты из списков (но по-прежнему принимаются)
> - [Issue #2625](https://github.com/link-assistant/hive-mind/issues/2625) — OpenCode Zen убрал nemotron-3-super-free, а его бесплатный уровень теперь отвечает `FreeTierError` (HTTP 403) всем клиентам, кроме OpenCode; прежняя модель по умолчанию работала через Kilo Gateway как `nvidia/nemotron-3-super-120b-a12b:free`, а недостающую в Agent запись провайдера передаёт Hive Mind ([agent#327](https://github.com/link-assistant/agent/issues/327))
> - [Agent PR #243](https://github.com/link-assistant/agent/pull/243) — Upstream: замена устаревшей qwen3.6-plus-free на nemotron-3-super-free в качестве модели по умолчанию
> - [Agent PR #234](https://github.com/link-assistant/agent/pull/234) — Upstream: qwen3.6-plus-free как модель по умолчанию, добавлена nemotron-3-super-free
> - [Agent PR #209](https://github.com/link-assistant/agent/pull/209) — Upstream: обновления бесплатных моделей (minimax-m2.5-free как модель по умолчанию)
> - [Agent Issue #208](https://github.com/link-assistant/agent/issues/208) — kimi-k2.5-free удалена из OpenCode Zen

## Доступные бесплатные модели

Hive-mind поддерживает бесплатные модели от двух провайдеров:

1. **OpenCode Zen** – Актуальный каталог выводит команда `opencode models`.
2. **Kilo Gateway** – Для Agent используйте указанную ниже бесплатную модель по умолчанию.

---

## Модель Kilo Gateway по умолчанию

- Модель по умолчанию для `--tool agent` — `kilo/nemotron-3.5-lightning-free`.
- Kilo Gateway ID — `nvidia/nemotron-3.5-lightning:free`
- Контекстное окно — 1,000,000
- Максимальный вывод — 65,536

Прежние списки моделей приведены для справки. Актуальная доступность указана в каталогах провайдеров. [OpenCode Zen](https://opencode.ai/zen/v1/models) · [Kilo Gateway](https://api.kilo.ai/api/gateway/models)

На 2026-12-09 в каталоге OpenCode Zen была `muse-ember-1.1-free` с нулевой ценой входных и выходных токенов. Модель `tinsel-alpha-free` больше не отображалась в публичном каталоге.

На 2026-12-09 в каталоге OpenCode Zen была `muse-ember-1.1-free` с нулевой ценой входных и выходных токенов. Модель `tinsel-alpha-free` больше не отображалась в публичном каталоге.

## Исторический список моделей OpenCode Zen

### 2. opencode/minimax-m2.5-free

- **Краткий псевдоним**: `minimax-m2.5-free`
- **Провайдер**: OpenCode Zen
- **Статус**: Устарела — models.dev помечает её как `deprecated`, а живой каталог OpenCode Zen её больше не содержит (Issue #2591). По-прежнему принимается, но не выводится в списках. Бывшая модель по умолчанию (Issues #1391, #1543)
- **Возможности**: Рассуждение, вызов инструментов, управление температурой
- **Контекстное окно**: 204 800 токенов
- **Лимит вывода**: 131 072 токенов
- **Стоимость**: Бесплатно (без платы за ввод/вывод)
- **Дата среза знаний**: Январь 2025
- **Дата релиза**: Февраль 2026
- **Открытые веса**: Да

### 3. opencode/gpt-5-nano

- **Краткий псевдоним**: `gpt-5-nano`
- **Провайдер**: OpenCode Zen
- **Статус**: Полностью поддерживается
- **Возможности**: Рассуждение, вызов инструментов, структурированный вывод, управление температурой
- **Контекстное окно**: ~400 000 токенов
- **Лимит вывода**: 128 000 токенов
- **Стоимость**: Бесплатно (без платы за ввод/вывод)
- **Дата среза знаний**: Январь 2025

### 4. opencode/big-pickle

- **Краткий псевдоним**: `big-pickle`
- **Провайдер**: OpenCode Zen
- **Статус**: Полностью поддерживается
- **Возможности**: Рассуждение, вызов инструментов, управление температурой
- **Контекстное окно**: ~200 000 токенов
- **Лимит вывода**: 128 000 токенов
- **Стоимость**: Бесплатно (без платы за ввод/вывод)
- **Дата среза знаний**: Январь 2025
- **Примечания**: Модель по умолчанию для `--tool opencode` начиная с Issue #2591 — это также модель по умолчанию самого OpenCode, когда ключ провайдера не настроен

### 5. Другие бесплатные модели OpenCode Zen (Issue #2591)

Бесплатно предоставляются живым каталогом OpenCode Zen на 2026-12-12. Каждый краткий псевдоним соответствует `opencode/<alias>` как для `--tool agent`, так и для `--tool opencode`:

| Краткий псевдоним             | Идентификатор модели                   |
| ----------------------------- | -------------------------------------- |
| `deepseek-v4.1-flash-free`    | `opencode/deepseek-v4.1-flash-free`    |
| `flint-v1.1-free`             | `opencode/flint-v1.1-free`             |
| `hy4-flash-free`              | `opencode/hy4-flash-free`              |
| `iceman-free`                 | `opencode/iceman-free`                 |
| `jev-1.13-free`               | `opencode/jev-1.13-free`               |
| `mimo-v2.6-flash-free`        | `opencode/mimo-v2.6-flash-free`        |
| `muse-ember-1.1-free`         | `opencode/muse-ember-1.1-free`         |
| `nemotron-3.5-lightning-free` | `opencode/nemotron-3.5-lightning-free` |
| `nemotron-3.5-super-vl-free`  | `opencode/nemotron-3.5-super-vl-free`  |
| `subq-savant-1.4-free`        | `opencode/subq-savant-1.4-free`        |

---

## Снятые с поддержки бесплатные модели OpenCode Zen

Следующие модели ранее были бесплатными, но больше недоступны:

| Модель              | Бывший идентификатор           | Статус                                                                                                                                                  |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Qwen 3.6 Plus Free  | `opencode/qwen3.6-plus-free`   | Бесплатная акция завершилась (апрель 2026) — теперь требуется подписка OpenCode Go. См. [agent#242](https://github.com/link-assistant/agent/issues/242) |
| Kimi K2.5 Free      | `opencode/kimi-k2.5-free`      | Удалена из OpenCode Zen (март 2026) — см. [agent#208](https://github.com/link-assistant/agent/issues/208)                                               |
| MiniMax M2.5 Free   | `opencode/minimax-m2.5-free`   | Помечена как устаревшая на models.dev и отсутствует в живом каталоге OpenCode Zen (октябрь 2026, Issue #2591)                                           |
| Grok Code Fast 1    | `opencode/grok-code`           | Снята с поддержки в январе 2026                                                                                                                         |
| MiniMax M2.1 Free   | `opencode/minimax-m2.1-free`   | Заменена на `opencode/minimax-m2.5-free`                                                                                                                |
| GLM 4.7 Free        | `opencode/glm-4.7-free`        | Больше не бесплатна в OpenCode Zen                                                                                                                      |
| Flint 40B Free      | `opencode/flint-40b-free`      | В списке бесплатных моделей OpenCode Zen его заменил `flint-v1.1-free`                                                                                  |
| Seaglass Alpha Free | `opencode/seaglass-alpha-free` | Больше не указан как бесплатный в OpenCode Zen                                                                                                          |

> **Примечание:** Актуальный список бесплатных моделей см. в [документации OpenCode Zen](https://opencode.ai/docs/providers/#opencode-zen) и [Agent CLI FREE_MODELS.md](https://github.com/link-assistant/agent/blob/main/FREE_MODELS.md).

---

## Исторический список моделей Kilo Gateway

[Kilo Gateway](https://kilo.ai) предоставляет доступ к 500+ AI-моделям через API, совместимый с OpenAI. Следующие бесплатные модели доступны без настройки API-ключа.

> **Примечание:** Эксклюзивные модели Kilo (модели, доступные только через Kilo Gateway) поддерживают краткие псевдонимы без префикса `kilo/`. Например, вы можете использовать `glm-5-free` вместо `kilo/glm-5-free`, поскольку эта модель уникальна для Kilo.

### 1. kilo/glm-5-free **Рекомендуется для Kilo**

- **Идентификатор модели**: `kilo/glm-5-free`
- **Краткий псевдоним**: `glm-5-free` (эксклюзивная модель Kilo)
- **Провайдер**: Kilo Gateway (Z.AI)
- **Статус**: Полностью поддерживается (Бесплатно на ограниченный срок)
- **Возможности**: Глубокое рассуждение, быстрый инференс, двуязычность (китайский/английский), вызов инструментов, структурированный вывод
- **Контекстное окно**: 202 752 токенов
- **Лимит вывода**: 131 072 токенов
- **Стоимость**: Бесплатно (предложение ограниченного срока)
- **Дата релиза**: 11 февраля 2026
- **Особые возможности**: "Соответствует Opus 4.5 во многих задачах" — [Kilo Blog](https://blog.kilo.ai/p/glm-5-free-limited-time)

### 2. kilo/glm-4.5-air-free

- **Идентификатор модели**: `kilo/glm-4.5-air-free`
- **Краткий псевдоним**: `glm-4.5-air-free` (эксклюзивная модель Kilo)
- **Провайдер**: Kilo Gateway (Z.AI)
- **Статус**: Полностью поддерживается
- **Возможности**: Ориентирована на агенты, облегчённая, быстрый инференс
- **Контекстное окно**: 131 072 токенов
- **Лимит вывода**: 65 536 токенов
- **Стоимость**: Бесплатно

### 3. kilo/minimax-m2.5-free

- **Идентификатор модели**: `kilo/minimax-m2.5-free`
- **Провайдер**: Kilo Gateway (MiniMax)
- **Статус**: Полностью поддерживается (обновлена с M2.1)
- **Возможности**: Высокая производительность общего назначения
- **Контекстное окно**: 204 800 токенов
- **Лимит вывода**: 131 072 токенов
- **Стоимость**: Бесплатно

### 4. kilo/deepseek-r1-free

- **Идентификатор модели**: `kilo/deepseek-r1-free`
- **Краткий псевдоним**: `deepseek-r1-free` (эксклюзивная модель Kilo)
- **Провайдер**: Kilo Gateway (DeepSeek)
- **Статус**: Полностью поддерживается
- **Возможности**: Продвинутое рассуждение, открытый исходный код, полностью открытые токены рассуждения
- **Контекстное окно**: 163 840 токенов
- **Лимит вывода**: 65 536 токенов
- **Стоимость**: Бесплатно

### 5. kilo/giga-potato-free

- **Идентификатор модели**: `kilo/giga-potato-free`
- **Краткий псевдоним**: `giga-potato-free` (эксклюзивная модель Kilo)
- **Провайдер**: Kilo Gateway
- **Статус**: Полностью поддерживается (Период оценки)
- **Возможности**: Оценочная модель общего назначения
- **Контекстное окно**: 256 000 токенов
- **Лимит вывода**: 131 072 токенов
- **Стоимость**: Бесплатно (в период оценки)

### 6. kilo/trinity-large-preview

- **Идентификатор модели**: `kilo/trinity-large-preview`
- **Краткий псевдоним**: `trinity-large-preview` (эксклюзивная модель Kilo)
- **Провайдер**: Kilo Gateway (Arcee AI)
- **Статус**: Полностью поддерживается (Предварительный просмотр)
- **Возможности**: Высокие возможности, предварительная версия модели
- **Контекстное окно**: 131 000 токенов
- **Лимит вывода**: 65 536 токенов
- **Стоимость**: Бесплатно (предварительный просмотр)

---

---

## Снятые с поддержки бесплатные модели Kilo Gateway

Следующие модели Kilo ранее были рекомендованными бесплатными, но были обновлены:

| Модель       | Бывший идентификатор     | Статус                                     |
| ------------ | ------------------------ | ------------------------------------------ |
| GLM 4.7      | `kilo/glm-4.7-free`      | Заменена на `kilo/glm-4.5-air-free`        |
| Kimi K2.5    | `kilo/kimi-k2.5-free`    | Заменена другими бесплатными моделями Kilo |
| MiniMax M2.1 | `kilo/minimax-m2.1-free` | Заменена на `kilo/minimax-m2.5-free`       |

> **Примечание:** Актуальную информацию о доступности см. в [документации по бесплатным моделям Kilo](https://kilo.ai/docs/advanced-usage/free-and-budget-models).

---

## Примеры использования

### Использование в командной строке

```bash
solve https://github.com/owner/repo/issues/123 --tool agent --model kilo/nemotron-3.5-lightning-free
hive https://github.com/owner/repo --tool agent --model kilo/nemotron-3.5-lightning-free
solve https://github.com/owner/repo/issues/123 --tool opencode --model big-pickle
solve https://github.com/owner/repo/issues/123 --tool opencode --model opencode/big-pickle
```

### Использование в Telegram-боте

```bash
/solve https://github.com/owner/repo/issues/123 --tool agent
/agent https://github.com/owner/repo/issues/123 --model kilo/nemotron-3.5-lightning-free
/opencode https://github.com/owner/repo/issues/123 --model big-pickle
```

### Прямое использование Agent CLI

```bash
# При прямом вызове Agent передайте встроенную конфигурацию провайдера.
LINK_ASSISTANT_AGENT_CONFIG_CONTENT='{"provider":{"kilo":{"models":{"nemotron-3.5-lightning-free":{"id":"nvidia/nemotron-3.5-lightning:free"}}}}}' \
  agent --model kilo/nemotron-3.5-lightning-free <<< "Your prompt here"
```

---

## Историческое руководство по выбору моделей

### Для различных сценариев использования

**Флагманские бесплатные модели**:

- `kilo/nemotron-3.5-lightning-free` — Контекстное окно 1,000,000
- `kilo/glm-5-free` — флагман Z.AI, соответствует Opus 4.5 во многих задачах (Kilo)

**Общего назначения и рассуждение**:

- `opencode/gpt-5-nano` — сильные возможности общего рассуждения
- `opencode/big-pickle` — хорошо сбалансированная производительность
- `kilo/minimax-m2.5-free` — высокая производительность общего назначения
- `kilo/deepseek-r1-free` — модель продвинутого рассуждения

**Для задач с большим контекстом**:

- `opencode/gpt-5-nano` — очень большой контекст (~400 000 токенов)
- `kilo/nemotron-3.5-lightning-free` — Контекстное окно 1,000,000
- `kilo/giga-potato-free` — большой контекст (256 000 токенов)
- `opencode/minimax-m2.5-free` — большой контекст (204 800 токенов)

**Ориентированные на агентов / программирование**:

- `kilo/glm-4.5-air-free` — создана специально для приложений на основе агентов
- `kilo/deepseek-r1-free` — оптимизирована для рассуждений и синтеза кода
- `opencode/minimax-m2.5-free` — высокая производительность в программировании

---

## Историческое сравнение провайдеров

| Характеристика      | OpenCode Zen                           | Kilo Gateway               |
| ------------------- | -------------------------------------- | -------------------------- |
| Бесплатных моделей  | 4 модели                               | 6 моделей                  |
| Модель по умолчанию | nemotron-3-super-free (~262K контекст) | glm-5-free (рекомендуется) |
| Формат API          | Совместимый с OpenAI                   | Совместимый с OpenAI       |
| Бесплатный API-ключ | `public`                               | `public`                   |
| Всего моделей       | 50+                                    | 500+                       |
| Флагман (бесплатно) | Nemotron 3 Super (~262K контекст)      | GLM-5 (ограниченный срок)  |
| Поддержка BYOK      | Да                                     | Да                         |
| Новые модели        | Nemotron 3 Super (Issue #1543, #1563)  | DeepSeek R1, GLM 4.5 Air   |

---

## Тестирование и валидация

Все бесплатные модели были протестированы и проверены на:

1. **Конфигурацию модели**: Все модели корректно настроены в `src/models/index.mjs`
2. **Интеграцию с CLI**: Все модели принимаются как hive-mind, так и agent CLI
3. **Совместимость с инструментами**: Все модели совместимы с опцией `--tool agent`
4. **Нечувствительность к регистру**: Модели можно указывать в любом регистре (например, `KILO/GLM-5-FREE`)
5. **Поддержку псевдонимов**: Краткие псевдонимы работают для всех моделей

---

## Обработка ошибок

При возникновении проблем с любой из этих моделей:

1. **Проверьте написание модели**: Убедитесь в использовании точного имени модели или псевдонима
2. **Обновите зависимости**: Запустите `npm install` для получения последней версии agent CLI
3. **Проверьте сеть**: Некоторые модели могут требовать подключения к интернету при первоначальной настройке
4. **Проверьте провайдера**: Убедитесь в корректности префикса провайдера (`opencode/` или `kilo/`)

---

## Связанная документация

- [Agent CLI FREE_MODELS.md](https://github.com/link-assistant/agent/blob/main/FREE_MODELS.md) — Канонический список бесплатных моделей upstream
- [Models Module](../src/models/index.mjs) — Единые данные модели, валидация, маппинг и информация
- [Agent CLI Documentation](https://github.com/link-assistant/agent) — Прямое использование agent CLI
- [Agent Kilo Documentation](https://github.com/link-assistant/agent/blob/main/docs/kilo.md) — Детали Kilo Gateway
- [Case Study: Issue #1282](./case-studies/issue-1282/README.md) — Анализ интеграции моделей Kilo
- [Case Study: Issue #1300](./case-studies/issue-1300/README.md) — Обновление бесплатных моделей (MiniMax M2.5, DeepSeek R1)
- [Issue #1391](https://github.com/link-assistant/hive-mind/issues/1391) — Обновление бесплатных моделей (minimax-m2.5-free как по умолчанию, kimi-k2.5-free устарела)
- [Case Study: Issue #1473](./case-studies/issue-1473/README.md) — Исправление распознавания моделей и синхронизация бесплатных моделей
- [Case Study: Issue #1543](./case-studies/issue-1543/README.md) — Обновление бесплатных моделей (qwen3.6-plus-free как по умолчанию, добавлена nemotron-3-super-free)
- [Case Study: Issue #1563](./case-studies/issue-1563/README.md) — Обновление бесплатных моделей (qwen3.6-plus-free устарела, nemotron-3-super-free как по умолчанию)
- [OpenCode Zen Documentation](https://opencode.ai/docs/providers/#opencode-zen) — Детали провайдера OpenCode Zen
- [Kilo Gateway Documentation](https://kilo.ai/docs/gateway) — Детали провайдера Kilo Gateway

---

**Последнее обновление**: 10 апреля 2026 г.
**Версия Hive-Mind**: 1.48.2
**Версия Agent CLI**: Последняя (с обновлениями бесплатных моделей из PR #243)
