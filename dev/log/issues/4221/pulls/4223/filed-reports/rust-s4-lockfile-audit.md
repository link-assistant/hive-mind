> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

**Evidence**

- npm lockfiles `.github/secretlint/package-lock.json` and `.github/dependency-policy/package-lock.json` are installed with `npm ci ... --no-audit` (`release.yml:273,276,704`). No workflow runs `npm audit` (`grep -rn 'npm audit' .github/workflows` finds only `--no-audit`).
- `pip-audit --strict ... -r requirements-dev.txt` runs only in `workflows.yml:191`. That workflow is path-filtered (`workflows.yml:6-8`) and has no `schedule:`.
- The only scheduled audit is `cargo audit` (`security.yml:29-72`, cron `0 6 * * 1`), which covers `Cargo.lock` only. `dependency-review` runs only on PRs and only sees changed dependencies.

This is the same blind spot that F3 exposed in hive-mind. An advisory such as GHSA-ghv9-86vm-4v8m, published after a lockfile was committed, does not fail anything until Dependabot happens to open a PR. Today both npm lockfiles audit clean and contain no `cross-spawn`. The related open issue #282 covers "a failed dependency audit must block release" (cargo only); none covers npm or pip audit coverage.

**Minimal reproduction**
```bash
git clone --depth 1 https://github.com/link-foundation/rust-ai-driven-development-pipeline-template t && cd t
grep -rn 'npm audit\|pip-audit' .github/workflows   # only workflows.yml:191 (path-filtered); no npm audit
grep -n 'schedule\|cron' .github/workflows/workflows.yml   # none
```

**Workaround**: run `npm audit --package-lock-only` in each `.github/*/` directory and `pip-audit -r requirements-dev.txt` by hand.

**Suggested fix**: in `security.yml`, add an `npm-audit` job that loops over `git ls-files -z '*package-lock.json'`, mirroring the existing cargo-audit loop, and fails when none are found. Move `pip-audit` into `security.yml` so it runs on the weekly schedule. Make the release DAG depend on those jobs, as #282 proposes for cargo.

