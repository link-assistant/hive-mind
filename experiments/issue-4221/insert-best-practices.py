"""Insert the issue #4221 best practices into docs/CI-CD-BEST-PRACTICES{,.ru,.zh,.hi}.md.

Each block goes right before an anchor heading, so every language gets the same
structure. Run once: python3 -I experiments/issue-4221/insert-best-practices.py
"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]

T = {
    'en': {
        'p1': """#### Diff a push from the last green head

**A gate that diffs only the newest push turns a red `main` green while the defect is still there.** In issue #4221 two web edits to `README.md` failed lint and the translation-sync check. The next push, a merge, changed other files, so the sync check compared only that push and passed. On `push`, keep the range `before..after` only when `before` has a successful run of the same workflow. Otherwise widen it to the newest ancestor that has one (`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`), and when no green head can be verified, keep the push range rather than anything narrower. Publish the chosen base as an output (`compare-base`) and pass it to every check that diffs.
""",
        'p8': """Hooks run only where someone installed them. A web edit on `main` never runs them (issue #4221), so CI must run the same checks over the whole tree, for example `npm run format:check` or `pre-commit run --all-files`.
""",
        'p15': """- **Audit every lockfile you install from.** A job that audits only the root lockfile misses the nested ones a workflow runs `npm ci` on. Find them with `git ls-files '*/package-lock.json'`, and keep accepted advisories per lockfile (issue #4221).
- **Override an exact transitive pin.** `command-stream` pins `cross-spawn` to exactly `7.0.6`, so `npm audit fix` offers only a downgrade. An `overrides` entry (`"cross-spawn": "^7.1.2"`) fixes the tree today. Report the pin upstream so the override can be removed later (link-foundation/command-stream#242).
""",
        'p17': """- **Let one run write an immutable cache key.** CodeQL's TRAP cache key is the CodeQL version plus the commit SHA, and an Actions cache entry cannot be overwritten. A scheduled or re-run analysis of an unchanged `main` therefore warns `Failed to save: Unable to reserve cache`. Enable `trap-caching` only for pull requests and the first push run of a commit (`github.run_attempt == '1'`) (issue #4221).
- **Parse the whole version range, and fail closed.** A freshness gate that understood only `>=X.Y.Z` reported `^22.22.2 || ^24.15.0 || >=26.0.0` as an error. Handle `||`, intersections, hyphen, caret, tilde and x-ranges, and report a range you cannot parse as unresolved, never as compatible (issue #4221).
- **Log a handled fallback as a warning.** An upload attempt that a later fallback recovers from is not an error. Keep ❌ for the outcome after every fallback has failed (issue #4221).
- **Keep a third-party action's deprecation warnings out of the log.** `actions/download-artifact@v8` extracts through `unzip-stream`, which calls `Buffer()` and prints DEP0005 on every download (actions/download-artifact#484). Download with `skip-decompress: true` and `digest-mismatch: error`, run the action with `NODE_OPTIONS=--throw-deprecation` so a new warning fails the step, and extract with a script that rejects absolute paths, `..`, links and duplicate names (`.github/actions/download-artifact`).
""",
    },
    'ru': {
        'p1': """#### Сравнивайте push с последним зелёным коммитом

**Проверка, которая смотрит только на diff последнего push, делает красный `main` зелёным, хотя дефект остаётся.** В задаче #4221 две правки `README.md` через веб-интерфейс провалили lint и проверку синхронизации переводов. Следующий push, merge-коммит, менял другие файлы, поэтому проверка синхронизации сравнила только его и прошла. Для `push` оставляйте диапазон `before..after`, только если у `before` есть успешный запуск того же workflow. Иначе расширьте его до ближайшего предка, у которого такой запуск есть (`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`), а если зелёный коммит найти не удалось, оставьте диапазон push и ничего не сужайте. Публикуйте выбранную базу как output (`compare-base`) и передавайте её каждой проверке, которая строит diff.
""",
        'p8': """Хуки работают только там, где их установили. Правка `main` через веб-интерфейс их не запускает (задача #4221), поэтому CI должен выполнять те же проверки по всему дереву, например `npm run format:check` или `pre-commit run --all-files`.
""",
        'p15': """- **Проверяйте каждый lockfile, из которого что-то устанавливается.** Задача, проверяющая только корневой lockfile, пропускает вложенные, на которых workflow запускает `npm ci`. Находите их через `git ls-files '*/package-lock.json'`, а принятые advisory храните отдельно для каждого lockfile (задача #4221).
- **Переопределяйте точный транзитивный pin.** `command-stream` закрепляет `cross-spawn` ровно на `7.0.6`, поэтому `npm audit fix` предлагает только понижение версии. Запись в `overrides` (`"cross-spawn": "^7.1.2"`) исправляет дерево уже сейчас. Сообщите о pin в upstream, чтобы потом убрать override (link-foundation/command-stream#242).
""",
        'p17': """- **Пусть неизменяемый ключ кэша записывает один запуск.** Ключ TRAP-кэша CodeQL состоит из версии CodeQL и SHA коммита, а запись кэша Actions нельзя перезаписать. Поэтому плановый или повторный анализ неизменённого `main` предупреждает `Failed to save: Unable to reserve cache`. Включайте `trap-caching` только для pull request и первого push-запуска коммита (`github.run_attempt == '1'`) (задача #4221).
- **Разбирайте диапазон версий целиком и при сомнении отказывайте.** Проверка свежести, понимавшая только `>=X.Y.Z`, сообщила об ошибке на `^22.22.2 || ^24.15.0 || >=26.0.0`. Поддерживайте `||`, пересечения, дефис, caret, tilde и x-диапазоны, а диапазон, который не удалось разобрать, отмечайте как неразрешённый, а не как совместимый (задача #4221).
- **Пишите обработанный fallback как предупреждение.** Попытка загрузки, после которой следующий fallback всё исправил, не является ошибкой. Оставьте ❌ для итога, когда не сработал ни один fallback (задача #4221).
- **Не пускайте в лог предупреждения об устаревании из сторонних action.** `actions/download-artifact@v8` распаковывает архивы через `unzip-stream`, который вызывает `Buffer()` и печатает DEP0005 при каждой загрузке (actions/download-artifact#484). Скачивайте с `skip-decompress: true` и `digest-mismatch: error`, запускайте action с `NODE_OPTIONS=--throw-deprecation`, чтобы новое предупреждение проваливало шаг, и распаковывайте скриптом, который отклоняет абсолютные пути, `..`, ссылки и повторяющиеся имена (`.github/actions/download-artifact`).
""",
    },
    'zh': {
        'p1': """#### 从最后一个通过的提交开始比较 push

**只比较最新一次 push 差异的检查，会让红色的 `main` 变绿，而缺陷依然存在。** 在 issue #4221 中，两次通过网页编辑 `README.md` 的提交导致 lint 和翻译同步检查失败。下一次 push 是一个合并提交，修改的是其他文件，因此同步检查只比较了这次 push 并通过了。对于 `push`，只有当 `before` 在同一 workflow 中有成功的运行时，才保留 `before..after` 范围。否则，将范围扩大到最近一个有成功运行的祖先提交（`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`）；如果无法验证任何通过的提交，则保留 push 范围，绝不缩小。将选定的基准作为输出（`compare-base`）发布，并传给每个基于差异的检查。
""",
        'p8': """钩子只在安装了它们的地方运行。在 `main` 上的网页编辑永远不会运行它们（issue #4221），因此 CI 必须对整个文件树运行同样的检查，例如 `npm run format:check` 或 `pre-commit run --all-files`。
""",
        'p15': """- **审计每一个用于安装的 lockfile。** 只审计根 lockfile 的任务会漏掉 workflow 运行 `npm ci` 的嵌套 lockfile。用 `git ls-files '*/package-lock.json'` 找到它们，并为每个 lockfile 单独记录已接受的安全公告（issue #4221）。
- **覆盖精确的传递依赖版本锁定。** `command-stream` 将 `cross-spawn` 精确锁定为 `7.0.6`，因此 `npm audit fix` 只能提供降级。一条 `overrides` 记录（`"cross-spawn": "^7.1.2"`）可以立即修复依赖树。向上游报告该锁定，以便日后移除 override（link-foundation/command-stream#242）。
""",
        'p17': """- **让一次运行写入不可变的缓存键。** CodeQL 的 TRAP 缓存键由 CodeQL 版本和提交 SHA 组成，而 Actions 缓存条目无法覆盖。因此，对未改变的 `main` 进行的定时分析或重新运行会警告 `Failed to save: Unable to reserve cache`。只为 pull request 和某个提交的第一次 push 运行（`github.run_attempt == '1'`）启用 `trap-caching`（issue #4221）。
- **完整解析版本范围，无法判断时按失败处理。** 只理解 `>=X.Y.Z` 的新鲜度检查把 `^22.22.2 || ^24.15.0 || >=26.0.0` 报告为错误。应支持 `||`、交集、连字符、caret、tilde 和 x 范围；无法解析的范围应报告为未解决，而不是兼容（issue #4221）。
- **把已处理的回退记录为警告。** 被后续回退挽救的上传尝试不是错误。❌ 只用于所有回退都失败之后的结果（issue #4221）。
- **不要让第三方 action 的弃用警告进入日志。** `actions/download-artifact@v8` 通过 `unzip-stream` 解压，它调用 `Buffer()`，每次下载都会打印 DEP0005（actions/download-artifact#484）。使用 `skip-decompress: true` 和 `digest-mismatch: error` 下载，用 `NODE_OPTIONS=--throw-deprecation` 运行该 action，使新的警告导致步骤失败，并用一个拒绝绝对路径、`..`、链接和重复文件名的脚本解压（`.github/actions/download-artifact`）。
""",
    },
    'hi': {
        'p1': """#### Push का diff आख़िरी green head से लें

**जो gate सिर्फ़ नवीनतम push का diff देखता है, वह लाल `main` को हरा कर देता है जबकि defect बना रहता है।** Issue #4221 में `README.md` के दो web edits ने lint और translation-sync check को fail किया। अगला push, एक merge, दूसरी फ़ाइलें बदलता था, इसलिए sync check ने सिर्फ़ उसी push की तुलना की और pass हो गया। `push` पर `before..after` range तभी रखें जब `before` का उसी workflow में successful run हो। नहीं तो उसे सबसे नए ऐसे ancestor तक बढ़ाएँ जिसका successful run हो (`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`), और जब कोई green head verify न हो सके तो push range ही रखें, उससे छोटी कभी नहीं। चुने गए base को output (`compare-base`) के रूप में publish करें और diff करने वाले हर check को दें।
""",
        'p8': """Hooks सिर्फ़ वहीं चलते हैं जहाँ किसी ने उन्हें install किया हो। `main` पर web edit उन्हें कभी नहीं चलाता (issue #4221), इसलिए CI को वही checks पूरे tree पर चलाने चाहिए, जैसे `npm run format:check` या `pre-commit run --all-files`।
""",
        'p15': """- **हर उस lockfile का audit करें जिससे install होता है।** सिर्फ़ root lockfile का audit करने वाला job उन nested lockfiles को छोड़ देता है जिन पर workflow `npm ci` चलाता है। उन्हें `git ls-files '*/package-lock.json'` से खोजें, और स्वीकार किए गए advisories हर lockfile के लिए अलग रखें (issue #4221)।
- **Exact transitive pin को override करें।** `command-stream` `cross-spawn` को ठीक `7.0.6` पर pin करता है, इसलिए `npm audit fix` सिर्फ़ downgrade सुझाता है। एक `overrides` entry (`"cross-spawn": "^7.1.2"`) tree को अभी ठीक कर देती है। Pin की रिपोर्ट upstream में करें ताकि बाद में override हटाया जा सके (link-foundation/command-stream#242)।
""",
        'p17': """- **Immutable cache key सिर्फ़ एक run लिखे।** CodeQL की TRAP cache key CodeQL version और commit SHA से बनती है, और Actions cache entry को overwrite नहीं किया जा सकता। इसलिए बिना बदले `main` का scheduled या re-run analysis `Failed to save: Unable to reserve cache` की warning देता है। `trap-caching` सिर्फ़ pull requests और किसी commit के पहले push run (`github.run_attempt == '1'`) के लिए चालू करें (issue #4221)।
- **पूरी version range parse करें, और संदेह में fail करें।** जो freshness gate सिर्फ़ `>=X.Y.Z` समझता था, उसने `^22.22.2 || ^24.15.0 || >=26.0.0` को error बताया। `||`, intersections, hyphen, caret, tilde और x-ranges संभालें, और जो range parse न हो सके उसे unresolved बताएँ, compatible कभी नहीं (issue #4221)।
- **संभाले गए fallback को warning के रूप में log करें।** जिस upload attempt को बाद का fallback संभाल लेता है, वह error नहीं है। ❌ को उस नतीजे के लिए रखें जब हर fallback fail हो जाए (issue #4221)।
- **Third-party action की deprecation warnings को log से बाहर रखें।** `actions/download-artifact@v8` `unzip-stream` से extract करता है, जो `Buffer()` call करता है और हर download पर DEP0005 छापता है (actions/download-artifact#484)। `skip-decompress: true` और `digest-mismatch: error` के साथ download करें, action को `NODE_OPTIONS=--throw-deprecation` के साथ चलाएँ ताकि नई warning step को fail करे, और ऐसी script से extract करें जो absolute paths, `..`, links और duplicate names को reject करती है (`.github/actions/download-artifact`)।
""",
    },
}

# Anchor = the first line of the heading that follows the block.
ANCHORS = {'p1': '### 2. ', 'p8': '### 9. ', 'p15': '### 16. ', 'p17': '## '}


def insert(text, key, block):
    lines = text.split('\n')
    if key == 'p17':
        start = next(i for i, l in enumerate(lines) if l.startswith('### 17. '))
        idx = next(i for i in range(start + 1, len(lines)) if lines[i].startswith('## '))
    else:
        idx = next(i for i, l in enumerate(lines) if l.startswith(ANCHORS[key]))
    # Bullets continue the list right above; paragraphs get their own block.
    j = idx
    while j > 0 and lines[j - 1] == '':
        j -= 1
    sep = [] if key in ('p15', 'p17') else ['']
    new = lines[:j] + sep + block.rstrip('\n').split('\n') + [''] + lines[j:]
    return '\n'.join(new)


for lang, blocks in T.items():
    path = ROOT / 'docs' / ('CI-CD-BEST-PRACTICES.md' if lang == 'en' else f'CI-CD-BEST-PRACTICES.{lang}.md')
    text = path.read_text(encoding='utf8')
    if 'issue #4221' in text or '#4221' in text:
        sys.exit(f'{path} already has the #4221 practices')
    for key in ('p17', 'p15', 'p8', 'p1'):
        text = insert(text, key, blocks[key])
    path.write_text(text, encoding='utf8')
    print('updated', path.relative_to(ROOT))
