> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.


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
git clone -q https://github.com/link-foundation/python-ai-driven-development-pipeline-template /tmp/sim && cd /tmp/sim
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

