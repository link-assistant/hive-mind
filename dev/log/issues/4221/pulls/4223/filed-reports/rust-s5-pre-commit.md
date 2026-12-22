> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

**Evidence**

`.pre-commit-config.yaml:1-42` defines `trailing-whitespace`, `end-of-file-fixer`, `check-yaml`, `check-toml`, `check-merge-conflict`, `check-added-large-files`, `cargo-fmt`, `cargo-clippy` and `shellcheck`. `pre-commit==4.7.0` is pinned in `requirements-dev.in`/`.txt`, and the `shellcheck` job installs it (`workflows.yml:188`). Nothing ever calls `pre-commit run`: `grep -rn 'pre-commit run' .github scripts` finds nothing. `main` is unprotected (`protected: false`, no rulesets), so direct web edits are possible, as with hive-mind F1. hive-mind's lint gate at least failed (Prettier). In the template, a web edit to `README.md` that adds trailing whitespace, a missing final newline, or leftover `<<<<<<<` conflict markers produces a green run. `cargo fmt` is enforced in CI, but only for Rust changes (see S1). The current tree is clean: no trailing whitespace or missing EOF newlines outside the excluded paths. No existing issue covers it (searched "pre-commit", "pre-commit run --all-files", "trailing whitespace", "branch protection").

**Minimal reproduction** (disposable fork): edit `README.md` on github.com, add `<<<<<<< HEAD` on a line plus a trailing space, and commit to `main`. CI/CD Pipeline is green: `validate-docs` runs `check-required-docs.sh`, which checks only for required sections. Locally, `pre-commit run --all-files` fails on the same commit.

**Workaround**: run `pre-commit run --all-files` locally before pushing, and avoid web edits.

**Suggested fix**: add a `pre-commit` job to `release.yml` that is not change-gated. It should reuse the hashed venv (`pip install --require-hashes -r requirements-dev.txt`) and run `SKIP=cargo-fmt,cargo-clippy,cargo-test pre-commit run --all-files --show-diff-on-failure`, since CI already runs those three. Document, or apply via ruleset, "require PR for `main`" for generated repositories.

