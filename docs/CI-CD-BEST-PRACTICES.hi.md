# AI-संचालित विकास के लिए CI/CD सर्वोत्तम प्रथाएँ (languages: [en](CI-CD-BEST-PRACTICES.md) • [zh](CI-CD-BEST-PRACTICES.zh.md) • hi • [ru](CI-CD-BEST-PRACTICES.ru.md))

यह दस्तावेज़ उन CI/CD सर्वोत्तम प्रथाओं का वर्णन करता है जो AI-संचालित development workflows की गुणवत्ता और विश्वसनीयता में महत्वपूर्ण सुधार करती हैं। सही तरीके से कॉन्फ़िगर किए जाने पर, Hive Mind AI solvers को CI/CD checks के साथ iterate करने के लिए मजबूर किया जाता है जब तक कि सभी tests pass न हो जाएँ, यह सुनिश्चित करते हुए कि code quality उच्चतम मानकों को पूरा करती है।

## AI विकास के लिए CI/CD क्यों महत्वपूर्ण है

Hive Mind का AI issue solver प्रत्येक pull request में CI/CD checks पर ध्यान देने के लिए निर्देशित है। यह एक शक्तिशाली feedback loop बनाता है:

1. **AI एक समाधान बनाता है** - Solver issue requirements के आधार पर code generate करता है
2. **CI/CD समाधान validate करता है** - Automated checks code quality verify करते हैं
3. **AI pass होने तक iterate करता है** - Solver issues को तब तक ठीक करता है जब तक सभी checks pass न हो जाएँ
4. **गुणवत्ता की गारंटी है** - सभी gates pass किए बिना कोई code merge नहीं होता

यह दृष्टिकोण सुनिश्चित करता है कि चाहे team में humans हों, AIs हों या दोनों, consistent quality बनी रहे।

## अनुशंसित CI/CD Templates

इन भाषा टेम्पलेट में CI/CD वर्कफ़्लो शामिल हैं।

| भाषा                  | Template Repository                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript/TypeScript | [js-ai-driven-development-pipeline-template](https://github.com/link-foundation/js-ai-driven-development-pipeline-template)                   |
| Rust                  | [rust-ai-driven-development-pipeline-template](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template)               |
| Python                | [python-ai-driven-development-pipeline-template](https://github.com/link-foundation/python-ai-driven-development-pipeline-template)           |
| Go                    | [go-ai-driven-development-pipeline-template](https://github.com/link-foundation/go-ai-driven-development-pipeline-template)                   |
| C#                    | [csharp-ai-driven-development-pipeline-template](https://github.com/link-foundation/csharp-ai-driven-development-pipeline-template)           |
| Java                  | [java-ai-driven-development-pipeline-template](https://github.com/link-foundation/java-ai-driven-development-pipeline-template)               |
| C/C++                 | [cpp-ai-driven-development-pipeline-template](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template)                 |
| PHP                   | [php-ai-driven-development-pipeline-template](https://github.com/link-foundation/php-ai-driven-development-pipeline-template)                 |
| Swift                 | [swift-ai-driven-development-pipeline-template](https://github.com/link-foundation/swift-ai-driven-development-pipeline-template)             |
| Kotlin                | [kotlin-ai-driven-development-pipeline-template](https://github.com/link-foundation/kotlin-ai-driven-development-pipeline-template/tree/main) |

> **सुझाव:** आपको template हाथ से चुनने की आवश्यकता नहीं है। `fix <repository-url> --ci-cd` चलाएं ([Automatic CI/CD Remediation](#automatic-cicd-remediation) देखें) और Hive Mind repository की भाषाओं का पता लगाकर आपके लिए मेल खाते templates का चयन कर लेता है।

## मुख्य CI/CD सिद्धांत

> **Hosted runner के operating system को pin करें।** `ubuntu-latest` जैसे
> बदलने वाले aliases repository diff के बिना मुख्य OS version बदल सकते हैं और
> migration notices उत्पन्न करते हैं। `ubuntu-24.04` जैसे स्पष्ट supported
> label का उपयोग करें, फिर compatibility की जाँच करने वाले अलग PR में upgrade
> करें।

### 1. केवल संबंधित फ़ाइल परिवर्तनों पर ही Checks चलाएं

**केवल तभी checks trigger करें जब संबंधित फ़ाइलें बदलें।** यह CI लागत और run times को नाटकीय रूप से कम करता है।

अपने workflow की शुरुआत में `detect-changes` job का उपयोग करें यह निर्धारित करने के लिए कि कौन सी file categories बदलीं:

```yaml
jobs:
  detect-changes:
    runs-on: ubuntu-24.04
    outputs:
      code-changed: ${{ steps.changes.outputs.code }}
      docs-changed: ${{ steps.changes.outputs.docs }}
      docker-changed: ${{ steps.changes.outputs.docker }}
      workflow-changed: ${{ steps.changes.outputs.workflow }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2
      - name: Detect changes
        id: changes
        run: node scripts/detect-code-changes.mjs
```

फिर प्रत्येक job को संबंधित output पर gate करें:

```yaml
test-suites:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.code-changed == 'true' || needs.detect-changes.outputs.workflow-changed == 'true'
  # ...

validate-docs:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docs-changed == 'true'
  # ...

docker-pr-check:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docker-changed == 'true' || needs.detect-changes.outputs.workflow-changed == 'true'
  # ...
```

**"code changes" detection से क्या exclude करें:**

- Markdown files (`*.md`) — documentation-only changes को changeset files की आवश्यकता नहीं है
- `.changeset/` folder — changeset metadata code नहीं है
- `data/` और `experiments/` folders — non-production content
- `.gitkeep` files — कोई functional impact नहीं वाली placeholder files

**बदलने पर हमेशा checks trigger करने वाली चीज़ें:**

- Source code files (`.mjs`, `.ts`, `.py`, `.rs`, `.go`, आदि)
- `package.json` / dependency manifests
- CI/CD workflow files (`.github/workflows/*.yml`)
- `Dockerfile` और संबंधित infrastructure files

#### कमिट और समीक्षा के लिए तैयार PR की जाँच

- **कमिट स्तर (`synchronize`)** में बदले हुए पैकेजों की लिंटिंग, प्रकार जाँच और तेज़ यूनिट टेस्ट चलाएँ। ये जाँचें ड्राफ़्ट PR पर भी चलती हैं। क्रिटिकल पाथ के लिए 5–10 मिनट का लक्ष्य रखें।
- **समीक्षा स्तर (`ready_for_review`)** में अधिक समय लेने वाले यूनिट, इंटीग्रेशन और एंड-टू-एंड टेस्ट चलाएँ। PR को ड्राफ़्ट के रूप में खोलें और पूरी जाँच चलाने के समय उसे समीक्षा के लिए तैयार चिह्नित करें।

`opened`, `reopened` और `edited` इवेंट हटाएँ। नए कमिट के बाद पूरी जाँच दोहराने के लिए PR को फिर से ड्राफ़्ट बनाकर समीक्षा के लिए तैयार चिह्नित करें या जाँच को मैन्युअल रूप से चलाएँ। `main` पर पूरी रिलीज़ जाँच रखें और मैन्युअल जाँच के लिए प्रकाशन से अलग मोड दें।

```yaml
on:
  pull_request:
    types: [synchronize, ready_for_review]
  push:
    branches: [main]
  workflow_dispatch:
```

समीक्षा रन उसी रिविज़न की जाँच करता है जिसने उसे शुरू किया। यदि मर्ज के लिए पूरी जाँच अनिवार्य है, तो वर्तमान रिविज़न की पूरी जाँच का परिणाम ज़रूरी करें। कमिट स्तर का सफल रन अकेले पर्याप्त नहीं है। मैन्युअल रन के लिए इच्छित PR रिविज़न या मर्ज परिणाम चुनें।

#### वर्कस्पेस ग्राफ़ से मोनोरेपो के टेस्ट चुनें

एक प्लानर जॉब वर्कस्पेस मैनिफ़ेस्ट (जैसे हर पैकेज की `package.json`) से ग्राफ़ पढ़े और बदले हुए पाथ को उनके पैकेजों से जोड़े।

- पैकेज स्वयं बदले तो उसका यूनिट टेस्ट सूट चलाएँ।
- इंटीग्रेशन टेस्ट के लिए हर बदले हुए पैकेज से ग्राफ़ को निर्भरताओं की उलटी दिशा में पार करें। बदले हुए पैकेज और उन पर सीधे या परोक्ष रूप से निर्भर सभी पैकेज जाँचें। ग्राफ़ में चक्र हो तब भी हरेक पैकेज पर एक ही बार जाएँ।
- यदि किसी पाथ का वर्ग तय न हो या ग्राफ़ या diff पता न चले तो सभी सूट चलाएँ। लॉकफ़ाइल, वर्कस्पेस कॉन्फ़िगरेशन और साझा टेस्ट सेटअप जैसे इनपुट को स्पष्ट रूप से सभी पैकेजों पर असर डालने वाला मानें।

प्लानर से जॉब मैट्रिक्स JSON में निकालें और खाली चयन के लिए `[]` दें। आउटपुट के अनुसार जॉब चलाएँ और सूट को शार्ड में बाँटें। उदाहरण के लिए `test-db` में `[{ "package": "api", "shard": "1/2" }, { "package": "api", "shard": "2/2" }]` हो सकता है।

```yaml
test-db:
  needs: [plan]
  if: ${{ !cancelled() && needs.plan.outputs.test-db != '[]' && (github.event_name != 'pull_request' || github.event.action == 'ready_for_review') }}
  strategy:
    matrix:
      include: ${{ fromJSON(needs.plan.outputs.test-db) }}
  # ...
```

#### Push का diff आख़िरी green head से लें

**जो gate सिर्फ़ नवीनतम push का diff देखता है, वह लाल `main` को हरा कर देता है जबकि defect बना रहता है।** Issue #4221 में `README.md` के दो web edits ने lint और translation-sync check को fail किया। अगला push, एक merge, दूसरी फ़ाइलें बदलता था, इसलिए sync check ने सिर्फ़ उसी push की तुलना की और pass हो गया। `push` पर `before..after` range तभी रखें जब `before` का उसी workflow में successful run हो। नहीं तो उसे सबसे नए ऐसे ancestor तक बढ़ाएँ जिसका successful run हो (`GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&event=push&status=success`), और जब कोई green head verify न हो सके तो push range ही रखें, उससे छोटी कभी नहीं। चुने गए base को output (`compare-base`) के रूप में publish करें और diff करने वाले हर check को दें।

### 2. फ़ाइल आकार सीमाएँ

**प्रति code file अधिकतम 1000-1500 lines लागू करें।**

यह constraint AI और human दोनों developers के लिए फायदेमंद है:

- AI models पूरी फ़ाइलें context windows के भीतर पढ़ और समझ सकते हैं
- Humans cognitive overload के बिना फ़ाइलों को navigate और comprehend कर सकते हैं
- Modular, well-organized code architecture के लिए मजबूर करता है

CI में उदाहरण enforcement (bash):

```bash
find src/ -name "*.mjs" -type f | while read -r file; do
  line_count=$(wc -l < "$file")
  if [ "$line_count" -gt 1500 ]; then
    echo "ERROR: $file has $line_count lines (limit: 1500)"
    echo "::error file=$file::File has $line_count lines (limit: 1500)"
    exit 1
  fi
done
```

**CI से पहले locally उल्लंघन पकड़ने के लिए file-size ESLint rule को CI check के साथ synchronize करें:**

```js
// eslint.config.mjs
{
  rules: {
    'max-lines': ['error', { max: 1500 }]
  }
}
```

#### सिर्फ़ घटने वाली बेसलाइन से फ़ाइल सीमा अपनाएँ

मौजूदा रिपॉज़िटरी में सीमा से बड़ी केवल ट्रैक की गई फ़ाइलों की पंक्ति संख्या JSON में कमिट करें, जैसे `{ "src/legacy.mjs": 1830 }`। हर प्रविष्टि उस फ़ाइल की अधिकतम पंक्ति संख्या तय करती है। सीमा से बड़ी नई फ़ाइल और बेसलाइन से अधिक बढ़ने वाली फ़ाइल अस्वीकार करें। `--update` से बेसलाइन में वर्तमान पंक्ति संख्या दर्ज करें और हटाई गई या सामान्य सीमा में आ चुकी फ़ाइलों की प्रविष्टियाँ मिटाएँ। फ़ाइल के छोटे होने के साथ बेसलाइन बदलाव कमिट करें। बेसलाइन बदलाव की तुलना लक्ष्य ब्रांच से करें ताकि सीमा बढ़ाकर या नई प्रविष्टि जोड़कर जाँच को दरकिनार न किया जा सके।

नई फ़ाइलों पर पहले दिन से सामान्य सीमा लागू होती है। मौजूदा बड़ी फ़ाइलें अलग-अलग PR में बाँटी जा सकती हैं। [चलने योग्य उदाहरण](../examples/ci-cd-pull-request-tiers/README.md) देखें।

### 3. Automated Code Formatting

Consistent formatting style debates को समाप्त करती है और diff noise कम करती है:

| भाषा                  | Tool                          |
| --------------------- | ----------------------------- |
| JavaScript/TypeScript | ESLint + Prettier             |
| Rust                  | rustfmt                       |
| Python                | Ruff                          |
| Go                    | gofmt                         |
| C#                    | dotnet format                 |
| Java                  | Spotless (Google Java Format) |
| C/C++                 | clang-format                  |
| PHP                   | PHP CS Fixer                  |
| Swift                 | `swift format`                |
| Kotlin                | ktlint                        |

सभी templates में pre-commit hooks शामिल हैं जो प्रत्येक commit से पहले automatically formatters चलाते हैं।

### 4. Static Analysis और Linting

Code review तक पहुँचने से पहले bugs पकड़ें और patterns लागू करें:

| भाषा                  | Tools                                               |
| --------------------- | --------------------------------------------------- |
| JavaScript/TypeScript | ESLint with strict rules                            |
| Rust                  | Clippy (pedantic + nursery)                         |
| Python                | Ruff + mypy                                         |
| Go                    | go vet + staticcheck                                |
| C#                    | .NET analyzers (warnings as errors)                 |
| Java                  | SpotBugs (maximum effort)                           |
| C/C++                 | clang-tidy + cppcheck (warnings as errors)          |
| PHP                   | PHPStan (max level)                                 |
| Swift                 | कंपाइलर चेतावनियों को त्रुटि मानें (`-warnings-as-errors`) |
| Kotlin                | Detekt                                              |

### 5. Fast-Fail Job Ordering

**सबसे तेज़ possible feedback देने के लिए slow checks से पहले fast checks चलाएं:**

```
Fast checks (~7-30s each):     Slow checks (~1-10 min each):
├── test-compilation            ├── test-suites (unit tests)
├── lint (format + ESLint)      ├── test-execution (integration)
└── check-file-line-limits      ├── docker-pr-check
                                └── helm-pr-check
```

Fast checks पर slow checks gate करें:

```yaml
test-suites:
  needs: [test-compilation, lint, check-file-line-limits]
  if: |
    always() &&
    !cancelled() &&
    !contains(needs.*.result, 'failure') &&
    needs.test-compilation.result == 'success' &&
    needs.lint.result == 'success' &&
    needs.check-file-line-limits.result == 'success'
```

#### जॉब की अवधि तय करें और सबसे लंबा काम पहले शुरू करें

बड़े रनर जॉब के लिए लगभग 5–30 मिनट का लक्ष्य रखें। तेज़ जाँचों को छोटा रखें और मापे गए समय के आधार पर लंबे सूट शार्ड करें, जैसे `--shard i/n`। हर जॉब के लिए `timeout-minutes` दें। वर्कफ़्लो टेस्ट में 30 मिनट की अधिकतम सीमा जाँचें और हर दर्ज अपवाद का जॉब नाम और अधिकतम समय तय करें। दोबारा इस्तेमाल किए जाने वाले वर्कफ़्लो के लिए बुलाए गए वर्कफ़्लो के अंदर के जॉब जाँचें।

एक जॉब में स्वतंत्र कामों को मापी हुई अवधि के घटते क्रम में सीमित संख्या में वर्करों पर चलाएँ। सबसे लंबे काम पहले शुरू करें और खाली स्लॉट में छोटे काम भरें। रनर के CPU, मेमोरी और सेवाओं की क्षमता के अनुसार वर्करों की संख्या रखें। निर्भर काम क्रम से चलाएँ और उनकी विफलता आगे पहुँचाएँ।

### 6. Changeset-Based Versioning

सभी templates एक changeset system उपयोग करते हैं जो:

- **Merge conflicts समाप्त करता है** - प्रत्येक PR एक independent changeset file बनाता है
- **Version bumps automate करता है** - Merging करते समय highest bump type जीतता है
- **Changelogs generate करता है** - Release notes automatically compiled होते हैं
- **Semantic versioning का समर्थन करता है** - patch/minor/major bumps explicit हैं

| भाषा                  | Tool                                   |
| --------------------- | -------------------------------------- |
| JavaScript/TypeScript | @changesets/cli                        |
| Rust                  | changelog.d + custom scripts           |
| Python                | Scriv                                  |
| PHP                   | changelog.d + custom scripts           |
| C/C++                 | changelog.d + custom scripts           |
| Swift                 | हर PR के लिए changeset + SwiftPM Git टैग |
| Kotlin                | Gradle changesets                      |
| Go, C#, Java          | Custom changeset workflows             |

**Docs-only PRs को changeset requirements से exempt करें:**

```yaml
changeset-check:
  needs: [detect-changes]
  if: github.event_name == 'pull_request' && needs.detect-changes.outputs.any-code-changed == 'true'
```

Documentation-only changes (`.md` files update करना) के लिए version bump की आवश्यकता नहीं होनी चाहिए।

### 7. Actual Merge Result Validate करें

**CI को वह test करना चाहिए जो actually merge होगा, न कि एक stale PR snapshot।**

जब किसी base branch पर PR खोला जाता है और बाद में base branch को नए commits मिलते हैं, तो GitHub merge preview stale हो सकती है। Checks चलाने से पहले fresh merge simulate करें:

```yaml
- name: Simulate fresh merge with base branch (PR only)
  if: github.event_name == 'pull_request'
  env:
    BASE_REF: ${{ github.base_ref }}
  run: |
    git config user.email "github-actions[bot]@users.noreply.github.com"
    git config user.name "github-actions[bot]"
    git fetch origin "$BASE_REF"
    BEHIND_COUNT=$(git rev-list --count HEAD..origin/$BASE_REF)
    if [ "$BEHIND_COUNT" -gt 0 ]; then
      git merge origin/$BASE_REF --no-edit || \
        (echo "::error::Merge conflict! PR must be rebased before merging." && exit 1)
    fi
```

यह सुनिश्चित करता है कि lint, file-size और अन्य checks final merged state को validate करें।

### 8. Pre-commit Hooks

Local quality gates टूटे हुए commits को CI तक पहुँचने से रोकते हैं:

1. Format check और auto-fix
2. Lint और static analysis
3. Type checking (जहाँ लागू हो)
4. File size validation
5. Secrets detection

यह "shift left" दृष्टिकोण CI की प्रतीक्षा करने के बजाय तुरंत issues पकड़ता है।

Hooks सिर्फ़ वहीं चलते हैं जहाँ किसी ने उन्हें install किया हो। `main` पर web edit उन्हें कभी नहीं चलाता (issue #4221), इसलिए CI को वही checks पूरे tree पर चलाने चाहिए, जैसे `npm run format:check` या `pre-commit run --all-files`।

### 9. Release Automation

Automated release workflows सुनिश्चित करते हैं:

- **कोई manual version management नहीं** - Versions automatically update होते हैं
- **OIDC trusted publishing** - CI में कोई API tokens आवश्यक नहीं (npm, PyPI, crates.io)
- **केवल validated releases** - Publishing से पहले सभी checks pass होने चाहिए
- **Dual trigger modes** - Automatic (on merge) और manual (workflow dispatch) दोनों
- **Version bump को सीधे default branch पर commit करें** - Release job अपना generated version commit (package metadata, lockfile, changelog, consumed changesets) `github-actions[bot]` के रूप में सीधे `main` पर push करता है, और यदि वह commit release metadata के अलावा कुछ भी बदलता है तो fail closed करता है। इसे auto-merged release pull request के रास्ते न भेजें: तब हर release एक और pull request और एक और branch जोड़ता है (no-deletion ruleset उसे हमेशा के लिए रखता है), और विफल run एक खुला release pull request छोड़ जाता है जिसे किसी को बंद करना पड़ता है
- **Rule से रुका हुआ push rule में ठीक होता है, workflow में नहीं** - जब कोई repository rule version push को अस्वीकार करे, तो release को rule के output के साथ विफल करें और rule को ठीक करें (उसे हटाएँ, या `github-actions` को bypass actor के रूप में जोड़ें)। हारी हुई दौड़ का rebase-and-retry रास्ता उसी शब्द को छापने वाली अस्वीकृति का एक अलग recovery है (देखें सिद्धांत 10)
- **Registry का उतना इंतज़ार करें जितना वास्तव में लगता है, और जांचने के लिए कभी दोबारा publish न करें** - `npm publish` उस समय से कई मिनट पहले सफल हो सकता है जब `npm view` version को देख पाता है। सितंबर 2026 में Hive Mind की देरी 2–9 s से बढ़कर 99–377 s हो गई, और 2.35.1 में 874 s लगे (issue #2923)। 330 s की window ने एक सफल release को लाल run बना दिया, जिसमें न GitHub release बनी, न Docker image, न Helm chart। Window को मापे गए data से बड़े margin के साथ तय करें (`experiments/npm-publish-lag-2923.mjs` Sigstore attestations से देरी मापता है), log करें कि हर इंतज़ार कितना चला, और `E409 Cannot publish over previously staged version` को failure नहीं बल्कि "पहले से publish हो चुका" मानें
- **"क्या release करने को कुछ है?" का फ़ैसला हर artifact से करें, केवल registry से नहीं** - अगर job publish के बाद रुक जाता है, तो अगला push npm पर version देखता है और release को हमेशा के लिए छोड़ देता है। GitHub release भी जांचें, और उसके न होने पर बिना version bump के release दोबारा चलाएं; विफल lookup का अर्थ "अज्ञात" है, जो कभी release नहीं करता

**PRs में manual version changes prohibit करें** — सभी version bumps CI release workflow द्वारा प्रबंधित होने चाहिए:

```yaml
version-check:
  if: github.event_name == 'pull_request'
  steps:
    - name: Check for version changes in package.json
      run: node scripts/check-version.mjs
```

### 10. Concurrency Control

**रद्द किए जा सकने वाले read-only checks को रद्द न किए जाने वाले write jobs से अलग रखें।** जब किसी workflow में दोनों तरह के काम हों, तब concurrency को job level पर configure करें:

```yaml
jobs:
  lint:
    # Job की पहचान (और मौजूद होने पर matrix values) शामिल करें, ताकि असंबंधित
    # checks parallel चलें और नया run केवल उसी पुराने check को बदले।
    concurrency:
      group: check-${{ github.workflow }}-${{ github.ref }}-${{ github.event.action == 'synchronize' && github.event.action || github.run_id }}-lint
      cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}
    # ...

  deploy:
    needs: [lint]
    if: ${{ !cancelled() && needs.lint.result == 'success' }}
    # main या किसी external deployment target पर लिखने वाले सभी jobs इस
    # repository-wide group का उपयोग करें, भले वे अलग workflows में हों।
    concurrency:
      group: main-writer-${{ github.repository }}-main
      cancel-in-progress: false
    # ...
```

- **Read-only jobs:** रनर का भार घटाने के लिए पुराने कमिट-स्तरीय रन रद्द करें। समीक्षा के लिए तैयार PR और `main` की हर रिविज़न की पूरी जाँच बनाए रखें। हर job को अलग suffix दें; matrix entries को parallel रखने के लिए संबंधित matrix values भी जोड़ें।
- **Dependent writers:** `needs` उपयोग करें और prerequisites की सफलता आवश्यक रखें। रद्द हुए prerequisite के बाद उसका write job शुरू नहीं होना चाहिए।
- **Active writers:** हर release, deploy, tag, generated-content push और दूसरे write job को `cancel-in-progress: false` वाला एक ही repository-scoped group दें। पहले से शुरू writer पूरा होता है और अगला writer queue में प्रतीक्षा करता है, चाहे वह किसी दूसरे workflow file से आया हो।
- **Workflow scope:** वर्कफ़्लो स्तर पर रद्द करने की अनुमति केवल ऐसे इवेंट को दें जो प्रकाशन, डिप्लॉयमेंट या रिपॉज़िटरी की स्थिति में बदलाव नहीं कर सकते। वर्कफ़्लो रद्द होने पर सक्रिय लेखक भी रुक जाएगा।

Default रूप से concurrency group में अधिकतम एक running और एक pending job रहता है; नया pending writer पुराने pending writer को बदल देता है। यदि हर queued write चलना आवश्यक है, तो writer के concurrency block में `queue: max` जोड़ें (अधिकतम 100 jobs प्रतीक्षा कर सकते हैं)। `queue: max` को `cancel-in-progress: true` के साथ उपयोग नहीं किया जा सकता, और execution order workflow dispatch order के बजाय jobs के प्रतीक्षा शुरू करने के समय पर आधारित होता है; इसलिए write jobs idempotent होने चाहिए।

Job conditions में `always()` के बजाय `!cancelled()` उपयोग करें ताकि cancellation job graph में सही ढंग से propagate हो। केवल `always()` लगाने से cancellation के बाद भी downstream work चल सकता है।

**Serialisation writer-ों का क्रम तय करता है, उनके लिए rebase नहीं करता।** Concurrency group यह तय करती है कि हर writer _कब_ चलेगा, यह नहीं कि उसने _क्या_ checkout किया है। `actions/checkout` `github.sha` को checkout करता है — वही commit जिसने run शुरू किया — इसलिए queue का दूसरा writer, पहले writer के land करते ही, branch से एक या अधिक commits पीछे शुरू होता है और उसका push अस्वीकार हो जाता है:

```
 ! [rejected]        main -> main (non-fast-forward)
```

इस बिंदु के बिना ऊपर की सलाह "दो writers टकराते हैं" को "दूसरा writer हर बार विफल होता है" में बदल देती है — यह बेहतर है, क्योंकि यह deterministic और स्पष्ट है, फिर भी release टूटा हुआ ही रहता है। `link-foundation/browser-commander` ने इस group को अक्षरशः लागू किया (तीन workflow files में तीन भाषाओं के releases, timings में शून्य overlap) और उसके तीन में से दो releases फिर भी इसी line पर समाप्त हुए। हर run सामान्य flaky CI जैसा दिखा, इसलिए नुकसान बिना ध्यान में आए जमा होता रहा: crates.io पर Rust crate 0.10.11 तक पहुँच गया जबकि `main` पर `Cargo.toml` अब भी 0.9.0 कहता था, और Python package कभी publish हुआ ही नहीं, क्योंकि job उस changelog push पर मरता है जो publish step से पहले आता है।

**इसे checkout में `ref: main` से मत "ठीक" करें।** इससे अस्वीकृति तो चुप हो जाती है, पर आप उस tree को build, test और publish करते हैं जिसे CI ने validate नहीं किया, और log में इसका कोई निशान नहीं होता। अस्वीकृति ईमानदार परिणाम है; जो कमी है वह recovery की है।

**हर write job को ऐसा push दें जो पहले अस्वीकृति को वर्गीकृत करे, फिर rebase करके दोबारा कोशिश करे।** Repository ruleset की अस्वीकृति (GH006, GH013 — "Changes must be made through a pull request") भी `[rejected]` छापती है, और कितने भी rebase किसी rule को संतुष्ट नहीं कर सकते; इसके बजाय rule के output के साथ विफल हों, ताकि rule ठीक किया जाए (देखें सिद्धांत 9)। दोबारा कोशिश करना केवल queue slot खर्च करता है और गलत कारण बताता है।

```js
for (let attempt = 1; attempt <= maxAttempts; attempt++) {
  const result = await run('git', ['push', remote, branch]);
  if (result.code === 0) return { pushed: true, attempt };
  // Rule को rebase से संतुष्ट नहीं किया जा सकता: rule के output के साथ विफल हों।
  if (isBlockedByRepositoryRule(result)) throw repositoryRuleError({ branch, version, cause: result });
  // Auth, network, गायब remote: rebase असली error को छिपा देता।
  if (!isNonFastForward(result) || attempt === maxAttempts) throw new CommandFailedError('git', ['push', remote, branch], result);
  await run('git', ['pull', '--rebase', remote, branch]);
}
```

- **साझा branch पर कभी `--force` नहीं, और कभी `--force-with-lease` भी नहीं।** दोनों ही हारी हुई दौड़ को उस काम के चुपचाप मिटने में बदल देते हैं जो आपसे आगे वाले writer ने land किया था। Rebase ही मुद्दा है: बाद वाला commit पहले वाले के ऊपर बैठना चाहिए।
- **Rebase के बाद वह सब दोबारा गणना करें जो उससे पहले निकाला गया था।** पुरानी tip के सापेक्ष चुना गया version number, changelog entry या tag उस writer द्वारा पहले ही लिया जा चुका हो सकता है जिसने queue जीती। योजना दोहराने के बजाय state दोबारा पढ़ें।
- **सफलता तभी बताएँ जब push land कर चुका हो।** Push की पुष्टि से पहले `version_committed=true` सेट करने वाला step downstream publish job को ऐसे commit पर काम करने देता है जो केवल उसी runner पर मौजूद है।
- **Retries की सीमा रखें और log में कारण बताएँ।** छोटी देरी के साथ कुछ प्रयास queue के लिए पर्याप्त हैं; वास्तव में protected branch के विरुद्ध अनंत loop तेज़ विफलता को लंबी विफलता बना देता है।

#### नया कमिट आने पर पूरी जाँच जारी रखें

वर्कफ़्लो और PR के अनुसार कमिट जाँच के समूह बनाएँ। केवल पुराने `synchronize` रन रद्द करें। समीक्षा और मैन्युअल रन को अलग-अलग रन कुंजियाँ दें ताकि कतार में लगे रन भी बचें। पुश को SHA से समूहित करें ताकि `main` की हर रिविज़न की जाँच बनी रहे।

```yaml
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}-${{ github.event_name }}-${{ github.event.action || 'run' }}-${{ (github.event_name == 'pull_request' && github.event.action == 'synchronize' && 'latest') || (github.event_name == 'push' && github.sha) || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}
```

जॉब स्तर के समूहों में कुंजी के साथ जॉब और मैट्रिक्स पहचान रखें। प्रकाशन और डिप्लॉयमेंट के लिए साझा, रद्द न होने वाला समूह रखें। वर्कफ़्लो स्तर पर रद्द करना तभी सुरक्षित है जब रद्द किए जा सकने वाले इवेंट केवल जाँच चलाते हों और प्रकाशन या डिप्लॉयमेंट न करते हों। [भाषा टेम्पलेट के पैच](../examples/ci-cd-pull-request-tiers/README.md) देखें।

### 11. Secrets Detection

CI में accidental credential leaks रोकें:

- `secretlint` या `truffleHog` जैसे tools का उपयोग करके secrets scan step शामिल करें
- Secrets detect होने पर CI तुरंत fail करें
- Environment variables या token values कभी log न करें

### 12. Documentation Validation

**CI में documentation files को code की तरह ही validate करें:**

- File size limits check करें (जैसे, docs के लिए अधिकतम 2500 lines)
- Key documents में required sections मौजूद हैं verify करें
- `lychee` जैसे tools का उपयोग करके broken links check करें

```yaml
validate-docs:
  needs: [detect-changes]
  if: needs.detect-changes.outputs.docs-changed == 'true'
  steps:
    - run: node tests/docs-validation.mjs
```

### 13. कंटेनर इमेज: प्रत्येक आर्किटेक्चर के लिए नेटिव रनर

**हर architecture को उसके अपने native runner पर बनाएँ।** GitHub public repositories के लिए मुफ़्त arm64 Linux runners (`ubuntu-24.04-arm`) देता है। x86 runner पर QEMU से arm64 emulation बहुत धीमा होता है और एक job में दोनों builds parallel के बजाय sequential चलते हैं।

```yaml
build-image:
  strategy:
    matrix:
      include:
        - platform: linux/amd64
          runner: ubuntu-24.04
        - platform: linux/arm64
          runner: ubuntu-24.04-arm
  runs-on: ${{ matrix.runner }}
  steps:
    - uses: docker/build-push-action@v7
      with:
        platforms: ${{ matrix.platform }}
        cache-from: type=gha
        cache-to: type=gha,mode=max
        outputs: type=image,push-by-digest=true,name-canonical=true,push=true

merge-manifest:
  needs: [build-image]
  steps:
    - run: docker buildx imagetools create -t $IMAGE:$VERSION $DIGESTS
```

- **`setup-qemu-action` का उपयोग न करें।** यह architecture emulation दर्शाता है; native runner उपयोग करें।
- **Users के हर architecture के लिए images प्रकाशित करें।** Single-architecture image Apple Silicon, Graviton और arm CI runners को बाहर कर देती है।
- **हमेशा cache करें।** हर build step पर `cache-from: type=gha` और `cache-to: type=gha,mode=max` सेट करें।
- **Release को image push पर निर्भर न करें।** पहले GitHub Release और language-registry package प्रकाशित करें, फिर images तैयार होने पर जोड़ें।
- **प्रकाशित परिणाम जाँचें।** Manifest में हर अपेक्षित platform और default branch के हर tag का GitHub Release होना चाहिए।

संदर्भ implementations: [`link-foundation/box`](https://github.com/link-foundation/box) और [`link-assistant/hive-mind`](https://github.com/link-assistant/hive-mind)।

### 14. Workflows को स्वयं Lint करें

**Pipeline भी code है, और default रूप से उसे कोई lint नहीं करता।** Workflow files में shell quoting bugs, अत्यधिक व्यापक `permissions`, unpinned actions और template-injection sinks जमा होते रहते हैं जिन्हें pipeline का कोई job नहीं देखता — क्योंकि हर job application को जाँचने में व्यस्त है।

`.github/` में परिवर्तन पर trigger होने वाले अपने अलग workflow में दो पूरक tools:

- [`actionlint`](https://github.com/rhysd/actionlint) — syntax, expressions, और (सबसे महत्वपूर्ण) हर `run:` block के भीतर का shell।
- [`zizmor`](https://docs.zizmor.sh/) — security audits: `excessive-permissions`, `unpinned-uses`, `template-injection`, `artipacked`।

```yaml
- uses: docker://rhysd/actionlint:1.7.12
  with:
    args: -color
```

- **actionlint को Docker image के रूप में चलाएँ, bare binary के रूप में नहीं।** Image में `shellcheck` और `pyflakes` शामिल हैं। जिस binary के `PATH` पर `shellcheck` नहीं है वह चुपचाप हर shell check छोड़ देता है और exit 0 करता है — तो हरा local run कुछ भी साबित नहीं करता। यही एक विवरण चौदह shell bugs मिलने और एक भी न मिलने के बीच का अंतर है।
- **zizmor के लिए SARIF की जगह annotations चुनें**, जब तक code scanning हर उस जगह सक्षम न हो जहाँ workflow चलता है। SARIF upload forks पर चुपचाप विफल होता है; annotations दोनों जगह स्पष्ट रूप से विफल होते हैं।
- **Severity floor नहीं, confidence floor सेट करें।** `--min-confidence medium` इस आधार पर filter करता है कि tool कितना निश्चित है, इस आधार पर नहीं कि finding कितनी गंभीर है। Floor के नीचे जो आता है उसकी एक बार समीक्षा करें और निर्णय दर्ज करें, बजाय बाद में यह पता चलने के कि floor एक वास्तविक finding छिपा रहा था।
- **Suppressions को एक file तक सीमित रखें, और लिखें कि उन्हें कब हटाया जा सकता है।** एक blanket `ignore` और gate का बिल्कुल न होना — दोनों में कोई अंतर नहीं है।

### 15. Dependency Tree का Audit करें

**Code scanning आपकी dependencies का audit नहीं करता, और PR-scoped dependency review उन dependencies का audit नहीं करता जो आपके पास पहले से हैं।** ये दोनों jobs मिलकर coverage जैसे दिखते हैं और बीच में एक छेद छोड़ देते हैं: CodeQL आपके source का विश्लेषण करता है, जबकि `dependency-review-action` केवल `pull_request` पर चलता है और केवल उन dependencies को देखता है जिन्हें PR _बदलता_ है। किसी ऐसे package के विरुद्ध प्रकाशित advisory जो एक वर्ष से pinned है, दोनों के लिए हमेशा के लिए अदृश्य है, क्योंकि कोई PR उस line को छूता ही नहीं।

```yaml
- run: npm audit --package-lock-only --audit-level=high
```

- **Lockfile का उसी रूप में audit करें जैसे वह commit हुआ है** (`--package-lock-only`)। यह वही रिपोर्ट करता है जो एक consumer को मिलेगा, और इसे किसी ऐसे resolution से हरा नहीं किया जा सकता जो केवल इसी runner पर होता है।
- **Job को schedule पर रखें**, केवल push पर नहीं। Code बदलना बंद हो जाने के बाद प्रकाशित हुई advisory को केवल एक scheduled run ही पकड़ सकता है।
- **Level स्पष्ट रूप से सेट करें।** Default `low` है, जो सबको job की अनदेखी करना सिखा देता है; कोई flag न होना और जानबूझकर `--audit-level=high` लगाना — ये दो अलग विफलताएँ हैं।
- **हर उस lockfile का audit करें जिससे install होता है।** सिर्फ़ root lockfile का audit करने वाला job उन nested lockfiles को छोड़ देता है जिन पर workflow `npm ci` चलाता है। उन्हें `git ls-files '*/package-lock.json'` से खोजें, और स्वीकार किए गए advisories हर lockfile के लिए अलग रखें (issue #4221)।
- **Exact transitive pin के लिए अस्थायी override लगाएँ।** जब `command-stream` ने `cross-spawn` को `7.0.6` पर pin किया था, तब `overrides` entry (`"cross-spawn": "^7.1.2"`) ने सुरक्षा समस्या हल की (link-foundation/command-stream#242)। Pin की रिपोर्ट upstream में करें और ठीक की गई dependency वाला release अपनाने के बाद override हटाएँ। `command-stream@4` को `cross-spawn@^8.0.0` चाहिए और वह 7.x की ज़रूरत वाले दूसरे packages के साथ चल सकता है।

### 16. Build करने से पहले सिद्ध करें कि आप Publish कर सकते हैं

**Pull request का काम code को test करना है; default branch पर push का काम release बनाना है।** ये दो अलग काम हैं, और एक गुम credential इनके लिए अलग-अलग अर्थ रखता है। Pull request पर यह एक warning है — forks के पास secrets होते ही नहीं, और code फिर भी test किया जा सकता है। Default branch पर यही उत्तर है: यदि किसी भी नियोजित release के लिए ज़रूरी कोई credential अनुपयोगी है, तो उसके बाद run जो कुछ भी करे वह release नहीं बना सकता, और build में बीता हर मिनट व्यर्थ है।

एक `preflight` job सबसे पहले रखें और हर publishing job को उस पर `needs:` करवाएँ।

```yaml
release-preflight:
  runs-on: ubuntu-24.04
  permissions:
    contents: read
    id-token: write # ताकि probe `npm publish` की ज़रूरत पड़ने से पहले ही OIDC की पुष्टि कर ले
  steps:
    - uses: actions/checkout@v7
    - env:
        PREFLIGHT_MODE: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'release' || 'report' }}
      run: node scripts/preflight-credentials.mjs --mode "$PREFLIGHT_MODE"

release:
  needs: [release-preflight]
  if: ${{ !cancelled() && needs.release-preflight.result == 'success' }}
```

- **Login से नहीं, एक write से probe करें।** ghcr.io का token endpoint किसी भी scope के लिए 200 लौटाता है और कुछ भी सत्यापित नहीं करता — push तब 403 से विफल होता है। docker.io अनाम push-scope अनुरोध का उत्तर 200 और केवल-pull `access` claim के साथ देता है। एक blob upload session खोलें (`POST /v2/<repo>/blobs/uploads/`) और उसे `DELETE <Location>` से रद्द करें: एक round trip, कुछ भी संग्रहीत नहीं, और जाँच का यही एकमात्र रूप है जो अनुमान नहीं है।
- **पहली नहीं, हर विफलता रिपोर्ट करें।** Preflight का मूल्य एक ऐसी रिपोर्ट है जो सभी गुम credentials के नाम बताए। Job को रोक देने वाला login step बाकी को छिपा देता है, इसलिए उसे `continue-on-error: true` रखें और निर्णय preflight script को करने दें।
- **केवल writability नहीं, reachability भी जाँचें।** GHCR package पहली push पर private होता है और तब तक private रहता है जब तक कोई क्लिक न करे; ऐसे package के और versions प्रकाशित करना जिसे कोई pull ही नहीं कर सकता, ठीक वही compute है जिसे यह job छोड़ने के लिए है। GitHub package visibility के लिए कोई API नहीं देता (packages REST API केवल GET/DELETE/restore है), इसलिए यह एक manual step है जिसे pipeline केवल पहचान कर नाम दे सकती है।
- **Trusted publishing को प्राथमिकता दें।** समाप्त होने वाला credential एक ऐसा release outage है जो कैलेंडर की तारीख का इंतज़ार कर रहा है। npm (`id-token: write` + `--provenance`) और Docker Hub (`DOCKERHUB_OIDC_CONNECTIONID`, कोई `password:` नहीं) दोनों OIDC का समर्थन करते हैं। कोशिश करने से पहले `ACTIONS_ID_TOKEN_REQUEST_URL` जाँचें — runner उसे तभी inject करता है जब `id-token: write` दिया गया हो, ताकि आधा-अधूरा setup token request के बारे में नहीं, permission के बारे में संदेश के साथ विफल हो।
- **प्रकाशित परिणाम को अनाम रूप से, और अलग से सत्यापित करें।** Release को कभी push पर मत टिकाइए (एक विफल mirror एक अच्छे release को मिटाए नहीं), लेकिन बाद में बिना किसी credential के अवश्य जाँचिए कि जो आपने प्रकाशित किया वह pull हो सकता है या नहीं। Authenticate करने वाली जाँच publisher का दृष्टिकोण मापती है; पाठक को न वह login मिलता है और न ही संदेह का लाभ।
- **अनुमान नहीं, `unknown` रिपोर्ट करें।** Timeout देने वाली या HTTP 429 लौटाने वाली registry ने यह नहीं कहा कि credential टूटा हुआ है, और जिस run में कुछ भी सत्यापित न हो सका वह pass नहीं है। बताइए कि इनमें से क्या हुआ: "0 सत्यापित, 3 unknown" पर कार्रवाई हो सकती है, "कोई विफलता नहीं" पर नहीं।
- **Upload करने से पहले tarball को मापें।** npm ने `@link-assistant/hive-mind` 2.40.0 और 2.40.1 को `E413 Payload Too Large` के साथ अस्वीकार किया, जबकि सभी builds pass हो चुके थे (2.40.1 का tarball 249,862,346 bytes का था); यहाँ स्वीकार हुआ सबसे बड़ा ज्ञात tarball 165,142,849 bytes का है। वास्तविक archive को इससे नीचे gate करें (`npm pack --dry-run --json | node scripts/check-npm-tarball-size.mjs --stdin`) और उसकी सबसे बड़ी files के नाम बताएँ। E413 नियतात्मक है, इसलिए retry करने के बजाय पहली बार में ही विफल करें। Platform-specific binaries को `optionalDependencies` से pinned per-platform packages के रूप में भेजें, जैसा `@openai/codex` करता है (#4050, `src/native-codex/PACKAGES.md`)।

### 17. टूटे हुए Pipeline और बदली हुई दुनिया में फ़र्क करें

**जो job ऐसे कारण से fail होता है जिसे कोई commit ठीक नहीं कर सकता, वह false negative है, और वह सभी को लाल रंग को अनदेखा करना सिखा देता है।** Issue #2625 में `main` पर एक साथ चार ऐसे job मिले: एक dependency gate जो हर push पर fail होता था क्योंकि upstream का नया major version आ गया था; एक cleanup जो हर दिन fail होता था क्योंकि ruleset branches को delete करने से रोकता है; एक dispatch जिसे GitHub ने शुरू होने से पहले ही अस्वीकार कर दिया; और एक log upload जिसने एक इनकार को तीन बार retry किया। हर एक ने अपने पास की असली failures को छिपा दिया।

```yaml
on:
  workflow_dispatch:
    inputs:
      bump_type:
        required: true
        default: patch # इसके बिना dispatch API HTTP 422 लौटाता है
```

- **बाहरी state पर pull request में रोकें; push पर केवल warning दें।** "एक नया version publish हुआ है" दुनिया के बारे में तथ्य है, commit के बारे में नहीं। Push को fail करना ऐसे बदलाव के लिए lint, tests और release को छोड़ देता है जिसने कुछ नहीं तोड़ा; इस पर कार्रवाई pull request में की जा सकती है।
- **Policy का इनकार एक निर्णय है, अस्थायी error नहीं।** `Resource not accessible by integration` (workflow का `GITHUB_TOKEN` gists नहीं बना सकता) और ruleset का `Repository rule violations found` हर प्रयास पर एक जैसा जवाब देते हैं। `HTTP 429` और `5xx` को retry करें; इनकार को एक बार report करें, बताएं कि क्या उसे अनुमति देगा, और आगे बढ़ें।
- **API से dispatch होने वाले workflow के हर input को default चाहिए।** `gh workflow run` form नहीं भर सकता: `default:` के बिना `required: true` input पर GitHub `HTTP 422: Required input '<name>' not provided` लौटाता है, और run बनता ही नहीं। Test से पुष्टि करें कि हर dispatch होने वाला workflow ठीक वही inputs स्वीकार करता है जो caller भेजता है।
- **जिस पर आप निर्भर हैं उसे बनाएं, या उसकी अनुपस्थिति सहें।** जिस repository में label कभी था ही नहीं, वहां `gh pr edit --add-label` `'<label>' not found` के साथ fail होता है। पहली बार उपयोग पर उसे बनाएं (`gh label create`), बजाय उस run को fail करने के जो अपना काम कर चुका है।
- **Logs वहां लिखें जहां upload step उन्हें खोजता है।** जो artifact step कुछ नहीं पाता वह `No files were found with the provided path` की warning देकर pass हो जाता है; जल्दी fail हुआ run — ठीक वही जिसके लिए artifact है — कोई सबूत नहीं छोड़ता। गायब log को tests में ज़ोर से fail होने दें, production में चुपचाप नहीं।
- **बताएं कि job क्यों skip हुआ।** Upstream के विफल होने पर skip होने वाला downstream workflow सही है, लेकिन चुपचाप कुछ न करने वाला हरा run "tested" जैसा पढ़ा जाता है। कारण को `::notice::` annotation के रूप में print करें ताकि वह run summary में दिखे (issue #2923)।
- **एक परिणाम, एक संदेश।** जो log एक ही error के लिए पहले "recovered and completed successfully" और फिर "❌ Agent reported error" कहता है, वह पढ़ने वाले को गलत दिशा में भेजता है। पहले अंतिम निर्णय निकालें, फिर केवल वही log करें जो सच है।
- **हरा bot run भी अटका हुआ हो सकता है।** जब तक कोई खुला group pull request मौजूद है, Dependabot `Deferring creation of a new pull request` लिखकर हरे रंग में समाप्त होता है, भले ही किसी नए major version ने उसे पीछे छोड़ दिया हो (dependabot/dependabot-core#16791)। Pull request #2285 52 दिन खुला रहा और उस पर 37 "Dependabot is rebasing this PR" banners जमा हुए, जबकि हर दैनिक run pass हुआ। Exit status नहीं, परिणाम जांचें: जब कोई bot pull request 14 दिन से पुराना हो या उस पर 2 से अधिक rebase banners हों, तो Dependabot Health workflow विफल होता है (issue #4055)।
- **केवल वही configure करें जो मौजूद है।** जिन compose files की हर image locally build होती है, उनके लिए Dependabot की `docker-compose` entry किसी dependency से match नहीं करती और हर run में `groups where no dependencies match` की चेतावनी देती है। Ecosystem सूची repository से निकालें और उसका test लिखें (issue #4055)।
- **बार-बार होने वाली विफलताओं को text से नहीं, अर्थ से समूहित करें।** जो health check विफलताओं को उनके सटीक संदेश से पहचानता है, वह `Could not pull …:2.40.0` और `…:2.40.1` को दो अलग faults गिनता है, इसलिए बारह एक जैसी विफलताएं पांच की सीमा तक कभी नहीं पहुंचतीं। तुलना से पहले versions, ids, hashes और paths हटाएं (issue #4055)।
- **Asynchronous release की प्रतीक्षा सीमा के साथ करें।** Async database pool `close()` लौटने के बाद worker thread पर अपने connections बंद करता है। जिस step को उसके तुरंत बाद "कोई खुला handle नहीं" चाहिए, उसे backoff और deadline के साथ poll करना चाहिए और बताना चाहिए कि वह किस holder की प्रतीक्षा कर रहा था, न कि पहली जांच पर ही विफल होना चाहिए (issue #4055)।
- **GitHub का कटा हुआ जवाब अस्थायी गड़बड़ी है, पर दोबारा सिर्फ़ पढ़ने वाला कॉल चलाएँ।** जब GitHub किसी HTTP error का body खाली या अधूरा भेजता है, तो `gh` status code के बिना सिर्फ़ `unexpected end of JSON input` छापता है। पढ़ने वाले कॉल (`GET`, `gh pr view`, GraphQL query) के लिए इसे retry करें, लिखने वाले कॉल के लिए नहीं: हो सकता है लिखना पहले ही हो चुका हो (issue #2571)। Polling loop को भी लगातार कुछ असफल polls झेलने चाहिए, पहली असफलता पर पूरा job fail नहीं करना चाहिए (issue #4149)।
- **Dispatch किया गया run dispatch के जवाब से लें, सूची से नहीं।** Run बनने के बाद भी `gh run list --workflow --branch` कई मिनट तक खाली रह सकता है। `return_run_details: true` के साथ `POST …/actions/workflows/{workflow}/dispatches` `workflow_run_id` और `html_url` लौटाता है। अगर run फिर भी न मिले, तो warning दें: dispatch सफल हुआ है, और नतीजे इकट्ठा करने वाला job उस run की रिपोर्ट करेगा जो कभी शुरू नहीं हुआ (issue #4149)।
- **Immutable cache key सिर्फ़ एक run लिखे।** CodeQL की TRAP cache key CodeQL version और commit SHA से बनती है, और Actions cache entry को overwrite नहीं किया जा सकता। इसलिए बिना बदले `main` का scheduled या re-run analysis `Failed to save: Unable to reserve cache` की warning देता है। `trap-caching` सिर्फ़ pull requests और किसी commit के पहले push run (`github.run_attempt == '1'`) के लिए चालू करें (issue #4221)।
- **पूरी version range parse करें, और संदेह में fail करें।** जो freshness gate सिर्फ़ `>=X.Y.Z` समझता था, उसने `^22.22.2 || ^24.15.0 || >=26.0.0` को error बताया। `||`, intersections, hyphen, caret, tilde और x-ranges संभालें, और जो range parse न हो सके उसे unresolved बताएँ, compatible कभी नहीं (issue #4221)।
- **संभाले गए fallback को warning के रूप में log करें।** जिस upload attempt को बाद का fallback संभाल लेता है, वह error नहीं है। ❌ को उस नतीजे के लिए रखें जब हर fallback fail हो जाए (issue #4221)।
- **Third-party action की deprecation warnings को log से बाहर रखें।** `actions/download-artifact@v8` `unzip-stream` से extract करता है, जो `Buffer()` call करता है और हर download पर DEP0005 छापता है (actions/download-artifact#484)। `skip-decompress: true` और `digest-mismatch: error` के साथ download करें, action को `NODE_OPTIONS=--throw-deprecation` के साथ चलाएँ ताकि नई warning step को fail करे, और ऐसी script से extract करें जो absolute paths, `..`, links और duplicate names को reject करती है (`.github/actions/download-artifact`)।

## Quality Enforcement रणनीति

Templates एक defense-in-depth दृष्टिकोण implement करते हैं:

```
Developer Machine    →    CI/CD Pipeline    →    Release
├── Pre-commit hooks      ├── detect-changes      ├── All checks pass
├── Local tests           ├── version-check       ├── Version bump
└── IDE integration       ├── changeset-check     ├── Changelog update
                          ├── test-compilation    └── Publish package
                          ├── lint (format+ESLint)
                          ├── check-file-line-limits
                          ├── test-suites
                          ├── test-execution
                          ├── validate-docs
                          └── docker-pr-check
```

प्रत्येक layer अलग-अलग issues पकड़ती है, यह सुनिश्चित करते हुए कि कोई समस्याग्रस्त code production तक नहीं पहुँचता।

## शुरू करें

1. **एक template चुनें** ऊपर की table से अपनी भाषा से मेल खाता हुआ
2. **इसे GitHub template के रूप में उपयोग करें** अपना नया repository बनाने के लिए
3. **Secrets configure करें** यदि publishing के लिए आवश्यक हो (OIDC preferred)
4. **Development शुरू करें** टेम्पलेट वर्कफ़्लो के साथ

AI solvers automatically सभी configured checks के साथ respect करेंगे और iterate करेंगे, CI/CD enforcement के बिना repositories की तुलना में उच्च quality output produce करेंगे।

### बहुभाषी रिपॉज़िटरी में Swift CI जोड़ें

1. Swift टेम्पलेट के एक ही संस्करण से `swift/ci/` और `.github/workflows/swift-ci.yml` को अपनी रिपॉज़िटरी में उन्हीं पथों पर कॉपी करें।
2. `.github/workflows/swift-checks.yml` जैसा कॉलर वर्कफ़्लो जोड़ें। उसे `contents: read` अनुमति दें और `./.github/workflows/swift-ci.yml` को `mode: embedded` और `pipeline-directory: swift/ci` के साथ कॉल करें। ट्रिगर अपनी डिफ़ॉल्ट ब्रांच और मर्ज कतार के अनुसार सेट करें। [Swift मोनोरेपो गाइड और कॉलर का उदाहरण](https://github.com/link-foundation/swift-ai-driven-development-pipeline-template/blob/main/docs/monorepo.md)
3. `package-directory` में `Package.swift` की डायरेक्टरी दें। अगर मैनिफ़ेस्ट रिपॉज़िटरी के रूट में है, तो `'.'` दें। `source-paths` में मैनिफ़ेस्ट, `Package.resolved` (अगर मौजूद है), सोर्स, टेस्ट और साझा टेस्ट डेटा के पथ लिखें। हर पंक्ति में एक पथ दें, जो रिपॉज़िटरी के रूट के सापेक्ष हो।
4. मौजूदा वर्कफ़्लो, Swift की विशेष जाँचें और रिलीज़ नीति बनाए रखें। एम्बेडेड मोड में CI सिर्फ़ पढ़ने की अनुमति के साथ चलता है। जाँचें कि Swift में बदलाव से Linux और macOS की जाँचें चलती हैं और सिर्फ़ दूसरी भाषाओं में बदलाव होने पर Swift कंपाइल नहीं होता।

## Automatic CI/CD Remediation

किसी मौजूदा repository के लिए, आपको इन प्रथाओं को हाथ से लागू करने की आवश्यकता नहीं है। `fix` command पूरे flow को automate करता है:

```bash
fix https://github.com/owner/repo --ci-cd
```

यह command:

1. **repository की भाषाओं का पता लगाता है** GitHub Linguist API (`GET /repos/{owner}/{repo}/languages`) का उपयोग करके, प्रति भाषा bytes की संख्या के अनुसार क्रमबद्ध।
2. **मेल खाते CI/CD templates का चयन करता है** ऊपर की table से, इस तरह क्रमबद्ध कि सबसे अधिक उपयोग की जाने वाली भाषा का template पहले आए।
3. **default branch पर हर active workflow के नवीनतम run का निरीक्षण करता है**, workflow inventory को सूचीबद्ध करके हर workflow के समयानुसार runs पढ़ता है और `head_branch` को locally जाँचता है (GitHub का workflow-specific branch index देर से update हो सकता है)। इससे पिछले commit पर असफल required workflow भी मिलता है, भले ही कोई व्यस्त workflow GitHub की 1,000-result combined-history सीमा भर दे या latest commit पर असंबंधित सफल runs हों, और deleted workflow की अंतिम failure हमेशा report नहीं होती। Inventory या per-workflow query असफल होने पर यह paginated combined branch history पर fallback करता है; latest commit की exact query केवल तब उपयोग होती है जब branch history में कोई active run न हो।
4. **एक remediation issue बनाता है** जो failing runs, पता लगाई गई भाषाओं, अनुशंसित templates, और इस दस्तावेज़ की वापसी link को सूचीबद्ध करता है। यह issue **Bug** type के साथ (और `bug` label के साथ) बनाया जाता है, और इसका title तथा text [मानक remediation template](https://github.com/link-assistant/web-capture/issues/139) से लिया जाता है।
5. **issue को `/solve --development-log --deep-analysis --auto-merge` को सौंपता है**, जो तब तक iterate करता है जब तक fixes merge न हो जाएँ। हर वह option जिसे `fix` स्वयं उपभोग नहीं करता (उदाहरण के लिए `--tool`, `--model`, `--think`) `/solve` को forward किया जाता है।

### issue Bug type क्यों है, और उसमें से क्या छोड़ा जाता है

`--development-log` template के पुराने case-study-folder निर्देश को प्रतिस्थापित करता है और artifacts को `./dev/log/issues/{issue-id}/pulls/{pull-id}` में एकत्र करता है। `/fix` पुराने paragraph को कभी उत्पन्न नहीं करता, चाहे `--no-solve` या options का आंशिक set उपयोग हो। `--deep-analysis` timeline, root-cause, debug-output और upstream-reporting guidance प्रदान करता है, इसलिए `fix` matching paragraphs को conditionally छोड़ता है ताकि वे दो बार न पहुँचें।

यह omission केवल इसलिए सुरक्षित है क्योंकि `/solve` root-cause संबंधी शब्दावली **केवल Bug type के issues के लिए** उत्सर्जित करता है — यही कारण है कि `fix` issue को Bug के रूप में बनाता है। issue types संगठन स्तर पर और labels repository स्तर पर configure होते हैं, इसलिए यदि target repository इनमें से किसी को स्वीकार नहीं करता, तब भी issue उनके बिना बना दिया जाता है।

किसी भी option combination से पुराना paragraph वापस नहीं आता; `--development-log` ही supported collection workflow है। बाकी conditional omissions को `--deep-analysis` नियंत्रित करता है।

### Language → Template Mapping

command पता लगाई गई भाषाओं को templates से इस प्रकार map करता है (JavaScript और TypeScript एक ही template साझा करते हैं, और C, C++ तथा CMake भी एक ही template साझा करते हैं):

| Detected Language(s)  | Template                                                         |
| --------------------- | ---------------------------------------------------------------- |
| JavaScript/TypeScript | `link-foundation/js-ai-driven-development-pipeline-template`     |
| Rust                  | `link-foundation/rust-ai-driven-development-pipeline-template`   |
| Python                | `link-foundation/python-ai-driven-development-pipeline-template` |
| Go                    | `link-foundation/go-ai-driven-development-pipeline-template`     |
| C#                    | `link-foundation/csharp-ai-driven-development-pipeline-template` |
| Java                  | `link-foundation/java-ai-driven-development-pipeline-template`   |
| C/C++, CMake          | `link-foundation/cpp-ai-driven-development-pipeline-template`    |
| PHP                   | `link-foundation/php-ai-driven-development-pipeline-template`    |
| Swift                 | `link-foundation/swift-ai-driven-development-pipeline-template`  |
| Kotlin                | `link-foundation/kotlin-ai-driven-development-pipeline-template` |

जिन भाषाओं के लिए कोई समर्पित template नहीं है (उदाहरण के लिए Shell या Dockerfile) उन्हें जानकारी के लिए issue में सूचीबद्ध किया जाता है, और निकटतम मेल खाते template की अनुशंसा की जाती है।

issue को बनाए बिना उसका पूर्वावलोकन करने के लिए `--dry-run` का उपयोग करें, और `/solve` शुरू किए बिना issue बनाने के लिए `--no-solve` का उपयोग करें:

```bash
fix owner/repo --ci-cd --dry-run
fix owner/repo --ci-cd --no-solve
```

repository का निरीक्षण होते ही issue बना दिया जाता है, लेकिन `/solve` तभी शुरू होता है जब default branch पर कोई GitHub Actions run pending न हो, ताकि AI का काम बदलती हुई default branch से शुरू न हो और उन runs पर निर्भर न करे जिनका परिणाम अभी बदलने वाला है। प्रतीक्षा हर 30 सेकंड में जाँच करती है, `--ci-wait-timeout <minutes>` (default 60) के बाद रुक जाती है और `--no-wait-for-ci` से छोड़ी जा सकती है। प्रतीक्षा के दौरान Telegram reply में अलग "⏳ CI/CD के पूरा होने की प्रतीक्षा" status दिखता है जिसमें अभी चल रहे runs होते हैं, और यदि runs प्रतीक्षा के दौरान पूरे हो गए तो उनके नवीनतम परिणाम issue पर comment के रूप में जोड़े जाते हैं ([issue #3326](https://github.com/link-assistant/hive-mind/issues/3326)):

```bash
fix owner/repo --ci-cd
fix owner/repo --ci-cd --ci-wait-timeout 30
fix owner/repo --ci-cd --no-wait-for-ci
```

## संदर्भ

- [Code Architecture Principles](https://github.com/link-foundation/code-architecture-principles)
- [Contributing Guidelines](./CONTRIBUTING.md)
- [Best Practices](./BEST-PRACTICES.md)

वास्तविक GitHub Hello World E2E रन इश्यू, पुल रिक्वेस्ट और परीक्षण शाखाएँ बनाते हैं। डिफ़ॉल्ट रूप से `ENABLE_REAL_GITHUB_E2E` को सेट न करें: निर्धारित और `workflow_run` रन केवल वैकल्पिक रिपॉज़िटरी वैरिएबल `ENABLE_REAL_GITHUB_E2E=true` से सक्षम होते हैं, जबकि मैन्युअल डिस्पैच उपलब्ध रहता है। डिफ़ॉल्ट यूनिट परीक्षण कैप्चर किए गए Agent, Claude और Codex आउटपुट को दोहराते हैं और उसी रन से बँधे साक्ष्य की जाँच करते हैं। वास्तविक रन के लिए परीक्षण संसाधनों की वास्तविक सफ़ाई अभी भी आवश्यक है; संरक्षित शाखाएँ रन को विफल रखती हैं। कैप्चर किए गए साक्ष्य के रिग्रेशन परीक्षण पास होने से #1483 की पूर्ण स्वीकृति या सभी क्लाइंटों में डिलीवरी की स्वीकृति सिद्ध नहीं होती।

पुल रिक्वेस्ट में डिफ़ॉल्ट रूप से आवश्यक स्रोत, निर्भरता और कैप्चर किए गए साक्ष्य के रिग्रेशन परीक्षण चलते हैं। `docker-pr-check` में वास्तविक Docker इमेज बिल्ड और कंटेनर इंटीग्रेशन के लिए वैकल्पिक रिपॉज़िटरी वैरिएबल `ENABLE_DOCKER_PR_BUILDS=true` आवश्यक है; उनके स्क्रिप्ट और अभिकथन उपलब्ध रहते हैं। डिफ़ॉल्ट शाखा का Docker प्रकाशन अब भी npm प्रकाशन के बाद वास्तविक रिलीज़ इमेज बनाता है। वैकल्पिक PR बिल्ड अतिरिक्त कवरेज देता है, डिफ़ॉल्ट शाखा के उत्पादन रिलीज़ सत्यापन का स्थान नहीं लेता।

पुल रिक्वेस्ट घटनाएँ और वास्तविक फ़ीचर शाखाओं पर स्पष्ट मैन्युअल रन `pull-request` स्रोत-परीक्षण प्रोफ़ाइल चलाते हैं। यह डिफ़ॉल्ट शाखा जैसा ही पूरा डिफ़ॉल्ट यूनिट सूट, उसी साझा रनर से, `--continue-on-failure` के साथ चलाती है, ताकि एक ही रन हर विफल फ़ाइल की सूची दे। Issue #4025 ने 13 फ़ाइलों वाले `pr-essential` उपसमुच्चय को बदला: बाकी ~690 डिफ़ॉल्ट परीक्षण केवल मर्ज के बाद चलते थे, और main एक सप्ताह में दो बार (रन 41801786544 और 42570340658) उन रिग्रेशन से लाल हुआ जिन्हें पुल रिक्वेस्ट ने कभी नहीं चलाया था, जबकि पहली विफलता पर रुकने से केवल पहली दिखती थी। `pr-essential` मार्कर तेज़ स्थानीय जाँच (`node scripts/run-tests.mjs --suite pr-essential`) के लिए बना रहता है, मर्ज की शर्त के रूप में नहीं। PR नंबर का नया इनपुट या चेकआउट लक्ष्य का ओवरराइड नहीं जोड़ा जाता। GitHub इंटीग्रेशन परीक्षण और उनके क्रेडेंशियल का समाधान केवल डिफ़ॉल्ट शाखा के `default` मोड में `ENABLE_REAL_GITHUB_E2E=true` होने पर चलता है।
