# python-ai-driven-development-pipeline-template vs hive-mind defects F1-F8

Audited: `link-foundation/python-ai-driven-development-pipeline-template` main @ `7a05d0515fac2966885b272302c1055985bc948b` (shallow clone at `/tmp/template-compare/python-repo`, read-only).
CI evidence: Security schedule run 46478867680 (2026-11-30, same SHA as push run 44965172079), CI/CD Pipeline push run 44965172202, Links schedule 46486058418, Dependabot Health 46585103029.

Summary: three shared defects, all **latent** (none visible on main today): F6 (TRAP cache on scheduled CodeQL), F1-analog (pre-commit hooks never enforced in CI; Markdown-only pushes skip lint), F2-analog (diff-gated main jobs; already tracked as template issue #177, the reverse direction is not covered). F3, F4, F5, F7, F8 not affected.

---

## Shared defects

### S1 (F6, latent). Scheduled CodeQL writes TRAP caches for an unchanged default-branch SHA

**Title suggestion:** Scheduled CodeQL run re-analyses the unchanged main SHA with TRAP caching enabled; the cache save collides with the push run's key once the cache passes the upload threshold

**Evidence**

`.github/workflows/security.yml:3-8` runs CodeQL on push to main *and* on a weekly cron:

```yaml
on:
  push:
    branches: [main]
  pull_request:
  schedule:
    - cron: '0 6 * * 1'
```

`.github/workflows/security.yml:111-115` initialises CodeQL without a `trap-caching` input, so the action's default (TRAP caching enabled in write mode on the default branch) applies to every event, including `schedule`:

```yaml
      - name: Initialize CodeQL
        uses: github/codeql-action/init@v4.39.3
        with:
          languages: ${{ matrix.language }}
          config-file: ./.github/codeql/codeql-config.yml
```

The scheduled run 46478867680 analysed `7a05d0515`, the same SHA push run 44965172079 analysed on 2026-11-22 (and schedule run 45222520349 analysed it again on 2026-11-23). Job `CodeQL (actions)` (142060384619) log:

```
Found 1 languages that support TRAP caching
Analyzing default branch. Skipping downloading of TRAP caches.
... codeql database trace-command ... -O=actions.trap.cache.dir=/home/runner/work/_temp/trapCaches/actions -O=actions.trap.cache.bound=1024 -O=actions.trap.cache.write=true ...
Skipping upload of TRAP cache for actions as it is too small
```

(`CodeQL (python)` 142060384058: "python does not support TRAP caching (missing option group)".)

So the configuration matches hive-mind F6 exactly. The warning has not appeared only because the template's `actions` TRAP cache is smaller than codeql-action's minimum upload size. It will show up when (a) the workflow surface grows, or (b) a consumer adds `javascript-typescript` to the matrix. (b) is likely: the template ships JavaScript (`.github/actions/artifact/*.mjs`, `.github/actions/deploy-pages/*.mjs`, `scripts/check-deprecated-packages.mjs`), but the matrix at `security.yml:105` only covers `[python, actions]`. hive-mind runs `javascript-typescript` and hits the warning: `Failed to save: Unable to reserve cache with key codeql-trap-1-<ver>-javascript-<sha>, another job may be creating this cache`.

**Minimal reproduction**

```bash
R=link-foundation/python-ai-driven-development-pipeline-template
gh api --allow-escape-sequences repos/$R/actions/jobs/142060384619/logs \
  | grep -E 'support TRAP caching|default branch|trap.cache.write|TRAP cache for'
```

To surface the warning, add `javascript-typescript` to the matrix, push to main, then trigger the schedule (or `workflow_dispatch`, if added) on the same SHA. The second run's post step logs `Failed to save: Unable to reserve cache`.

**Workaround:** Ignore the warning. It is cosmetic and analysis still succeeds.

**Suggested fix** (one line, `security.yml` init step):

```yaml
        with:
          languages: ${{ matrix.language }}
          config-file: ./.github/codeql/codeql-config.yml
          # A scheduled run re-analyses the SHA the push run already cached;
          # writing the same immutable cache key again only produces a warning.
          trap-caching: ${{ github.event_name != 'schedule' }}
```

Add a workflow test (the template already has `tests/test_workflows.py` style assertions) that pins this expression. Optionally consider adding `javascript-typescript` to the CodeQL matrix, since shipped `.mjs` is currently not scanned.

Existing template issue: none (searched "TRAP", "trap cache", "codeql schedule", "scheduled CodeQL", "cache reserve").

---

### S2 (F1-analog, latent, false-negative). Pre-commit hooks are never enforced in CI, and Markdown-only pushes skip lint entirely

**Title suggestion:** Direct web edits bypass `.pre-commit-config.yaml` and CI never re-runs those hooks, so whitespace/EOF/YAML/TOML violations land on main green

**Evidence**

`.pre-commit-config.yaml:7-20` declares the generic hooks `trailing-whitespace`, `end-of-file-fixer`, `check-yaml`, `check-added-large-files`, `check-merge-conflict`, `check-toml` and `debug-statements`. No workflow runs them. `grep -rn "pre-commit" .github/workflows scripts` matches only the `paths:` filters at `.github/workflows/workflows.yml:13,24`. CI re-implements only ruff, mypy, shellcheck and secretlint (`release.yml:175-220`, `workflows.yml:154-161`).

The lint job runs only when non-Markdown "code" changed (`release.yml:113-120`):

```yaml
    if: |
      !cancelled() && (
        github.event_name == 'workflow_dispatch' ||
        needs.detect-changes.outputs.any-code-changed == 'true'
      )
```

`scripts/detect_code_changes.py:112-115` treats any `*.md` file as non-code:

```python
def is_excluded_from_code_changes(file_path: str) -> bool:
    if file_path.endswith(".md"):
        return True
```

The only job that runs for Markdown pushes is `validate-docs` (`release.yml:224-248`). It checks only required `##` headings (`scripts/check-required-docs.sh`) and line counts (`scripts/check_file_size.py`).

hive-mind F1 was caught by CI (Prettier in `npm run format:check`). In the template, the same direct-to-main web edit would land green. The tree is clean today: an emulation of the trailing-whitespace and EOF hooks over `git ls-files` found no violations.

**Minimal reproduction** (local, on a scratch copy):

```bash
cp -r python-repo /tmp/sim && cd /tmp/sim
git commit -q --allow-empty -m base; BEFORE=$(git rev-parse HEAD)
printf 'trailing   \n' >> README.md; printf 'no newline' >> CONTRIBUTING.md
git commit -qam "web edit"
GITHUB_EVENT_NAME=push GITHUB_BEFORE_SHA=$BEFORE GITHUB_OUTPUT=/dev/stdout python3 -I scripts/detect_code_changes.py
#   any-code-changed=false   -> lint skipped
#   docs-changed=true
bash scripts/check-required-docs.sh   # exit 0 -> validate-docs green
```

**Workaround:** Run `pre-commit run --all-files` locally after any web edit. Require PRs for main, so web edits go through a branch where the PR author is expected to run hooks.

**Suggested fix:** Add a CI job, unconditional or gated on `any-code-changed || docs-changed`, that runs the same hooks against the full tree:

```yaml
  pre-commit:
    name: Pre-commit hooks (full tree)
    runs-on: ubuntu-26.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7.0.1
        with: { persist-credentials: [REDACTED]
      - uses: actions/setup-python@v7.1.0
        with: { python-version: '3.15.2' }
      - run: pipx run pre-commit==<pinned> run --all-files --show-diff-on-failure
```

Add it to `pipeline-status` `needs`. Optionally add a Markdown formatter/linter (for example `mdformat --check` or markdownlint via pre-commit), because no Markdown formatting rule exists today.

Existing template issue: none (searched "pre-commit", "pre-commit run", "end-of-file", "trailing whitespace", "Markdown lint", "web editor").

---

### S3 (F2-analog, latent). Diff-gated jobs on main: a later push whose diff skips the gate reports green while the earlier failure persists

**Already tracked:** template issue **#177 (OPEN)**, "Docs-only main push can report green while the preceding failed test remains". It covers code failure followed by a docs-only push. The reverse direction is not mentioned there and should be added as a comment or addendum rather than a new issue.

**Evidence**

- `release.yml:234-238`: `validate-docs` runs only when `docs-changed == 'true'`.
- `release.yml:113-120`, `:308`, `:393`: lint, test and build run only when `any-code-changed == 'true'`.
- `scripts/check-pipeline-status.sh:31` treats `skipped` as passing: `elif selection == "failed" and result not in {"success", "skipped", "cancelled"}`.
- `scripts/detect_code_changes.py:95-97` compares only `GITHUB_BEFORE_SHA..HEAD`:

  ```python
  if before and before != "0" * 40:
      print(f"Comparing push: {before} to HEAD")
      output = git(*diff, before, "HEAD", "--")
  ```

  It never asks whether `before` passed.

Reverse sequence (not in #177): push 1 deletes `## Quick Start` from README, and `validate-docs` fails. Push 2 changes only `src/`, so `docs-changed=false`, `validate-docs` is skipped and the pipeline is green while README still lacks the required section. This is the hive-mind F2 pattern: the check is full-state when it runs, but whether it runs depends on the diff.

**Minimal reproduction:** As in the S2 scratch copy: commit a README with a removed required heading, then a commit touching only `src/my_package/__init__.py`, and run `detect_code_changes.py` with `GITHUB_BEFORE_SHA` set to the first commit. The output is `docs-changed=false`.

**Workaround:** Re-run the failing workflow manually on the new head, or push a no-op touch of a docs/code file.

**Suggested fix** (matches the downstream fix referenced in #177 and hive-mind's #4221 work): when the push predecessor's CI/CD run for `before` is not `success`, widen the compare base back to the last green main SHA, or force every gated job to run. Expose this as a `compare-base` output from `detect-changes` and use it for both `any-code-changed` and `docs-changed`. Add a regression test for both directions.

---

## Not affected

- **F3 (cross-spawn GHSA-ghv9-86vm-4v8m):** The only npm lock is `.github/actions/artifact/package-lock.json` (247 packages). It has no `cross-spawn` entry (`grep -c` = 0), and `npm audit --package-lock-only` reports 0 vulnerabilities at every severity. An OSV batch query of all 101 registry packages in `uv.lock` returned no advisories. Coverage exists anyway: `scripts/audit-npm-locks.sh` audits every tracked lock at `moderate`, and it runs on the weekly schedule (`security.yml:71-77`).
- **F4 (freshness gate stale pins):** No freshness gate exists. Updates rely on Dependabot (`.github/dependabot.yml`, weekly, 7-day cooldown). Open Dependabot PRs #174-#176 mean main pins are a few versions behind by design, but nothing warns or fails on that.
- **F5 (`||` / compound range parsing):** No regex range parsing in `scripts/` or `.github/actions/*`. The only spec evaluation uses `packaging.requirements.Requirement` / `.specifier` (`tests/test_project_metadata.py:8,26-28,52-57`), which handles `>=3.9,<4`. `requires-python = ">=3.15"` (`pyproject.toml:11`) is never parsed by hand.
- **F7 (download-artifact@v8 DEP0005):** No `actions/download-artifact` or `upload-artifact` is used, and tests forbid it (`tests/test_release_workflow.py:222`, `tests/test_workflows.py:207`). The vendored `.github/actions/artifact` downloads with `skipDecompress: true` and extracts with Python (`transport.mjs:61-69`), bypassing unzip-stream's `new Buffer()`. The round-trip is CI-tested with `node --throw-deprecation` (`workflows.yml:195,232`). Fixed via template issues #86 and #125.
- **F8 (handled fallback logged as error):** Every `::error` in `scripts/` sits on a non-zero exit path. Retries log `::warning` (`simulate-fresh-merge.sh:55`) and PR-only skips log `::warning` (`check-dependency-graph.sh:51-52`). No `❌` is used anywhere. A sweep of 15 successful jobs in the latest main runs (Security, Links, Dependabot Health, CI/CD) found 0 `##[error]`, `##[warning]`, `❌` or `DeprecationWarning` lines.
- **Out of scope, for context:** Every CI/CD Pipeline push run on main since at least 2026-11-09 is red, only because `Release Preflight (credentials)` gets PyPI `422 invalid-publisher` (a trusted publisher is not configured). This is intentional fail-closed behaviour (#74/#108) and needs a maintainer. A permanently red main does mask new regressions, though, which compounds S3. Dependabot Updates run 46234685743 (npm, `/.github/actions/artifact`) failed on 2026-11-29, but Dependabot Health is green.

---

## Best practices hive-mind could adopt (relevant to F1-F8)

1. **Audit every tracked lockfile, not just the root one (F3).** Template `scripts/audit-npm-locks.sh:25` enumerates `git ls-files -z -- ':(glob)**/package-lock.json'` and audits each. hive-mind `security.yml:136-138` audits only `./package-lock.json`, yet `experiments/issue-3785/native-{codex,gemini,qwen}/stock-cli/package-lock.json` are consumed by `native-*-auth-experiment.yml` and `scripts/build-native-codex.py`. They are clean today (0 advisories, no cross-spawn) but unmonitored. (Template origin: #132.)
2. **Full-state documentation check instead of diff-only (F2).** Template `scripts/check-required-docs.sh` validates a requirements table against the whole tree whenever it runs. hive-mind's `tests/test-docs-language-sync.mjs` should likewise compare the full current README.{ru,zh,hi} against README.md (section/heading parity), not only files in the push diff. Combine it with the compare-base widening already in progress for #4221. (Template origin: #72. The template's own residual gap is #177.)
3. **Evaluate version ranges with a real spec library (F5).** The template uses `packaging` specifiers. hive-mind should replace `/^>=\s*(\d+\.\d+\.\d+)$/` in `scripts/dependency-freshness.lib.mjs` with `semver.satisfies(nodeVersion, range)` / `semver.intersects` and add `^22.22.2 || ^24.15.0 || >=26.0.0` as a fixture.
4. **CodeQL TRAP caching off for schedule (F6).** Neither repo does this yet. Fixing both together avoids drift (see S1).
5. **Live npm deprecation check, strict on schedule (F3/F4).** Template `scripts/check-deprecated-packages.mjs` plus `security.yml:79-86` (`DEPRECATED_FAIL: ${{ github.event_name == 'schedule' }}`) queries the registry for every locked version. It warns on PR/push and fails on schedule. hive-mind has no equivalent, so deprecations only surface as install-time noise. (Template origin: #128.)
6. **Treat deprecations as errors in CI-owned JS (F7).** The template runs its action tests and a real artifact round-trip with `node --throw-deprecation` (`workflows.yml:195,199,232`). hive-mind could run its own `scripts/*.mjs` tests under `NODE_OPTIONS=--throw-deprecation` so first-party DEP warnings fail fast. For the third-party `download-artifact@v8` warning, the template's vendored transport is a working but heavyweight alternative (bundled `dist/`, own lockfile). Tracking upstream actions/download-artifact#484 is the cheaper option.
7. **Exact action version pins plus Dependabot github-actions (F6/F7).** The template pins `codeql-action/init@v4.39.3`, `checkout@v7.0.1` and so on, so behaviour changes (new default TRAP caching, new deprecation output) arrive as reviewable Dependabot PRs. hive-mind uses floating majors (`codeql-action/init@v4`, `download-artifact@v8`, `upload-artifact@v7`), so such changes land silently on the next run.
8. **Annotation discipline (F8).** Template convention: `::warning` for retries and expected skips, `::error` only immediately before a non-zero exit (e.g. `check-dependency-graph.sh:51-55`: warning on PR, error plus `exit 1` on main). hive-mind could codify this with a small test that greps `scripts/*.mjs` for `❌`/`::error` outside failure paths, or route fallbacks through a `logHandled()` helper that prints `ℹ`/`::notice`.
9. **Run pre-commit hooks in CI (F1).** Neither repo fully does this: the template not at all (S2), and hive-mind relies on husky plus `format:check`. Not a template practice to copy, but the shared lesson is that local hooks must have a CI twin over the full tree.
