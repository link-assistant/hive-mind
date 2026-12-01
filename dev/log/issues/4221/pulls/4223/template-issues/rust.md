# link-foundation/rust-ai-driven-development-pipeline-template vs hive-mind F1–F8

Template audited at `main` = `1d29f5541bce3fd47925c0b498937aee19776121` (2026-11-23, "chore: release v0.22.8"), shallow clone at `/tmp/template-compare/rust-repo`. Runs inspected: CI/CD Pipeline 45090928431 (latest main push, b5fea95c2), Security scheduled runs 46487262151 / 45230004269 (unchanged SHA 1d29f5541), Workflows 46176633176, Dependabot 46176414217. `main` is unprotected (`gh api repos/<repo>/branches/main -q .protected` → `false`, no rulesets).

---

## Shared defects

### S1 (F2 analogue). Push-to-main change detection only looks at `HEAD^1..HEAD`, so a later non-code push turns a red `main` green

**Evidence**

`scripts/detect-code-changes.rs:131-137`. Every non-PR event compares only the last commit:

```rust
    } else {
        println!("Comparing HEAD^1 to HEAD");
        exec_in(
            "git",
            &["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"],
```

`.github/workflows/release.yml:441-455` (`lint`) and `:541+` (`test`) only run when that diff reports code:

```yaml
    if: |
      ... && (
        needs.cargo-lock.result == 'success' && (
          github.event_name == 'workflow_dispatch' ||
          needs.detect-changes.outputs.rs-changed == 'true' ||
          ...
          needs.detect-changes.outputs.any-code-changed == 'true'
```

`validate-docs` (`release.yml:118-134`) is also gated on `docs-changed == 'true'`. `check-required-docs.sh` checks the whole tree, but it only runs when the diff contains docs. The CI/CD Pipeline has no `schedule:` trigger, so nothing re-validates the full state of `main`. `auto-release` needs `build.result == 'success'` (`release.yml:884`), so nothing gets published. The run is still green, though, and `Pipeline Status` passes.

This is the same failure mode as hive-mind F2, where a diff-only language-sync check gave a false negative on the next push. The open template issue #272 covers the opposite PR-side problem (too many re-runs). Its suggested fix, porting the JS template's `previousHeadPassed` verified range, would fix this too if it were applied to `push` as well. No issue covers the push-to-main false negative.

**Minimal reproduction** (in a disposable fork)
1. Push a commit to `main` that breaks `cargo fmt --check` (for example, add `fn  x(){}` to `src/lib.rs`). CI/CD Pipeline → `Lint and Format Check` fails, and the run is red.
2. Push a second commit that only edits `README.md`, or anything under `docs/`.
3. `Detect Changes` logs `Comparing HEAD^1 to HEAD`, with `any-code-changed=false` and `rs-changed=false`. `lint`, `test` and `build` are skipped, `Pipeline Status` passes, and the latest run on `main` is green while `src/lib.rs` is still unformatted.

**Workaround**: re-run the failed run instead of pushing on top of it, or trigger `workflow_dispatch`. Lint and test always run on that path.

**Suggested fix**: on `push`, widen the compared range to the last head whose CI/CD Pipeline run succeeded. Use `GET /repos/{repo}/actions/workflows/{file}/runs?branch=main&status=success&per_page=1`, then `git diff <last-green>..HEAD`, which needs `actions: read`. Fall back to the full tree when that head is missing or not an ancestor. hive-mind now feeds `detect-changes.outputs.compare-base` ("widened back to the last green head when the previous push did not pass") into its docs-sync step, and the JS template's `previousHeadPassed` is the PR-side version of the same idea. Optionally, add a weekly `schedule:` full run of lint and test on `main`.

---

### S2 (F8 analogue). A handled crates.io trusted-publishing fallback raises a `failure` annotation on every release run

**Evidence**

`.github/workflows/release.yml:939-950` (auto-release); the same pattern is at `:1137-1146` (manual release):

```yaml
      - name: Authenticate with crates.io (trusted publishing)
        id: crates_auth
        uses: rust-lang/crates-io-auth-action@3268eb4... # v1.0.6
        continue-on-error: true # Existing repositories may still need token fallback.
      ...
      - name: Verify selected publishing credential
        env:
          CARGO_REGISTRY_TOKEN: ${{ steps.crates_auth.outputs.token || secrets.CARGO_REGISTRY_TOKEN || secrets.CARGO_TOKEN }}
```

Check-run annotations on successful `Auto Release` jobs on `main`: 137440215986 (run 45090928431), 137029617170 (run 44963789174) and 136703062284 (run 44856758554). Each one shows:

```
[failure] Failed to retrieve token from Cargo registry. Status: 400. Error: No Trusted Publishing config found for repository `link-foundation/rust-ai-driven-development-pipeline-template`.
```

The next step in the same job logs `PASS: crates.io publish token and crate scope accepted` and `Release preflight: 1 verified, 0 failed, 0 unknown`. The job succeeds and publishes with the token. The error is expected and handled, but it is reported at error severity: a red line and a "failure" annotation on a green run. That is exactly hive-mind F8. Every repository generated from the template inherits it until it configures trusted publishing. No existing issue covers it (searched "crates-io-auth-action", "trusted publishing", "Trusted Publishing config").

**Minimal reproduction**
```bash
gh api repos/link-foundation/rust-ai-driven-development-pipeline-template/check-runs/137440215986/annotations \
  -q '.[]|.annotation_level+" "+.message'
```

**Workaround**: configure trusted publishing on crates.io for the repository, or ignore the annotation.

**Suggested fix**: only run `crates-io-auth-action` when the repository opts in, for example `if: ... && vars.CRATES_IO_TRUSTED_PUBLISHING == 'true'`. Otherwise go straight to the token and print `::notice::Trusted publishing not enabled; using CARGO_REGISTRY_TOKEN`. Alternatively, do the OIDC exchange in `scripts/preflight-credentials.sh` and classify HTTP 400 "No Trusted Publishing config found" as a `::notice`. Add a policy test that rejects `continue-on-error: true` on steps whose failure is an expected branch.

---

### S3 (F4 analogue). A stale action pin makes `main` emit a warning on every Security run; the fix PR sits unmerged

**Evidence**

`.github/workflows/security.yml:44-46` and `release.yml:769`:

```yaml
      - uses: taiki-e/install-action@cfdb7ed4ccc7c7dce37759eae89dc5674b469b39 # v2.90.3
        with:
          tool: cargo-audit@0.23.0
```

Annotation on `Cargo audit` in scheduled runs 46487262151 (check-run 142090311966) and 45230004269 (137890621377):

```
[warning] install-action: cargo-audit is supported but version 0.23.0 for 'x86_64_linux' is not supported (updating install-action might resolve this); fallback to cargo-binstall
```

The cause is that the v2.90.3 manifest knows cargo-audit only up to 0.22.2, while v2.90.7 knows 0.23.0. Dependabot PR #258 ("bump taiki-e/install-action from 2.90.3 to 2.90.7", opened 2026-11-21) is `MERGEABLE`/`CLEAN` with 40 checks passing, but it has not been merged. Six more Dependabot PRs (#276–#281) are also open. The template has no freshness gate, so this warning is the only signal. No existing issue covers it.

**Minimal reproduction**
```bash
for t in v2.90.3 v2.90.7; do gh api "repos/taiki-e/install-action/contents/manifests/cargo-audit.json?ref=$t" -q .content | base64 -d | jq -c '.latest'; done
# {"version":"0.22.2"}  then  {"version":"0.23.0"}
```

**Workaround**: merge #258.

**Suggested fix**: merge #258. Add a check to `scripts/check-workflow-tools.rs` that every `tool: name@version` pinned through `install-action` exists in that action revision's `manifests/<tool>.json`, so a tool bump cannot outrun the action pin. Alternatively, fail the step when install-action prints `fallback to cargo-binstall`.

---

### S4 (F3 analogue, detection gap). npm and pip lockfiles are never audited on a schedule, so a newly published advisory goes unnoticed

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

---

### S5 (F1 analogue). Repository hygiene hooks run only locally; web edits on unprotected `main` bypass them, and CI never runs them

**Evidence**

`.pre-commit-config.yaml:1-42` defines `trailing-whitespace`, `end-of-file-fixer`, `check-yaml`, `check-toml`, `check-merge-conflict`, `check-added-large-files`, `cargo-fmt`, `cargo-clippy` and `shellcheck`. `pre-commit==4.7.0` is pinned in `requirements-dev.in`/`.txt`, and the `shellcheck` job installs it (`workflows.yml:188`). Nothing ever calls `pre-commit run`: `grep -rn 'pre-commit run' .github scripts` finds nothing. `main` is unprotected (`protected: false`, no rulesets), so direct web edits are possible, as with hive-mind F1. hive-mind's lint gate at least failed (Prettier). In the template, a web edit to `README.md` that adds trailing whitespace, a missing final newline, or leftover `<<<<<<<` conflict markers produces a green run. `cargo fmt` is enforced in CI, but only for Rust changes (see S1). The current tree is clean: no trailing whitespace or missing EOF newlines outside the excluded paths. No existing issue covers it (searched "pre-commit", "pre-commit run --all-files", "trailing whitespace", "branch protection").

**Minimal reproduction** (disposable fork): edit `README.md` on github.com, add `<<<<<<< HEAD` on a line plus a trailing space, and commit to `main`. CI/CD Pipeline is green: `validate-docs` runs `check-required-docs.sh`, which checks only for required sections. Locally, `pre-commit run --all-files` fails on the same commit.

**Workaround**: run `pre-commit run --all-files` locally before pushing, and avoid web edits.

**Suggested fix**: add a `pre-commit` job to `release.yml` that is not change-gated. It should reuse the hashed venv (`pip install --require-hashes -r requirements-dev.txt`) and run `SKIP=cargo-fmt,cargo-clippy,cargo-test pre-commit run --all-files --show-diff-on-failure`, since CI already runs those three. Document, or apply via ruleset, "require PR for `main`" for generated repositories.

---

## Not affected

- **F1 (Prettier/README)**: no Prettier or markdown formatter exists; README formatting is not checked at all (see S5 for the hook gap).
- **F3 (cross-spawn < 7.1.0)**: `npm audit --package-lock-only` reports "found 0 vulnerabilities" for both `.github/secretlint` and `.github/dependency-policy`. `cross-spawn` is absent from every lockfile, and `examples/javascript-first/package.json` has no dependencies. `cargo audit` passed in scheduled run 46487262151.
- **F5 (engines `||` range crash)**: no engines/range parser exists. `.github/dependency-policy/check.mjs:2` reads "Offline coverage policy. Dependabot performs the registry/version lookups.", and `scripts/wait-for-crate.rs:155` uses `semver::Version::parse`.
- **F6 (CodeQL TRAP cache on schedule)**: latent only. `security.yml:8` has a cron trigger and `:98` uses `codeql-action/init@v4` without `trap-caching`. The matrix is `[rust, actions]` (`:91`), though: Rust has no TRAP caching, and the scheduled log shows `Analyzing default branch. Skipping downloading of TRAP caches.` and `Skipping upload of TRAP cache for actions as it is too small`, with no warning annotations on the CodeQL jobs of 46487262151 or 45230004269. A downstream that adds `javascript-typescript` to the matrix would hit F6; adding `trap-caching: ${{ github.event_name != 'schedule' }}` would prevent that.
- **F7 (download-artifact@v8 DEP0005)**: worked around. `.github/actions/download-artifact/action.yml:24-33` pins v8.0.2 with `skip-decompress: true`, `digest-mismatch: error` and `NODE_OPTIONS: --throw-deprecation`, and extracts via `scripts/extract-artifacts.py`. Workflows run 46176633176 log shows 0 `DEP0005`/`DeprecationWarning` lines.
- **F8 in scripts**: no `❌` markers in `scripts/` or `.github/`. Handled skips use `::notice` (`release.yml:793`, `:1592`). The only F8 instance is S2.
- (F9-adjacent, out of scope) Dependabot npm update job 46176414217 for `/.github/dependency-policy, /.github/secretlint` failed with `dependency_file_not_supported` / HTTP 400 "invalid or unauthorized changes".

---

## Best practices hive-mind could adopt

1. **F7: a composite download-artifact wrapper that removes the deprecated extractor and turns deprecations into failures.** The template's `.github/actions/download-artifact/action.yml` combines `skip-decompress: true`, `digest-mismatch: error`, `NODE_OPTIONS: --throw-deprecation` and a tested Python extractor (`scripts/extract-artifacts.py`), plus an `Artifact round trip` job (`workflows.yml:29-78`) that byte-compares named, pattern and merged layouts. hive-mind calls `actions/download-artifact@v8` directly at `release.yml:691, 816, 1056, 1181`. No hive-mind issue exists (searched "skip-decompress", "DEP0005", "throw-deprecation", "download-artifact Buffer").
2. **F3: audit every tracked lockfile, not just the root one.** The template's cargo-audit step enumerates `git ls-files -z -- 'Cargo.lock' '*/Cargo.lock'` and fails if none are found (`security.yml:52-72`). hive-mind's `npm-audit` job audits only `package-lock.json`, but `native-gemini-auth-experiment.yml:67` runs `npm ci --prefix experiments/issue-3785/native-gemini/stock-cli` from a lockfile that is never audited. The codex and qwen `stock-cli` lockfiles and `experiments/issue-3785/native-codex/transaction-dependencies/Cargo.lock` are also unaudited. All of them audit clean today. No hive-mind issue exists (searched "experiments package-lock", "npm audit lockfile experiments").
3. **F3/F4: an enforced Dependabot coverage policy.** `.github/dependency-policy/check.mjs`, run in CI at `release.yml:279-282`, walks `git ls-files` and fails when any npm, cargo, pip, docker, actions, pre-commit or toolchain manifest lacks a `dependabot.yml` entry, or lacks a 7-day cooldown. hive-mind's `dependabot.yml` covers npm only at `/`, so the lockfiles above get no update PRs. No hive-mind issue exists (searched "dependabot coverage", "dependency-policy").
4. **F5: leave version and range semantics to a real implementation.** The template does no hand-rolled range parsing; registry lookups are delegated to Dependabot and versions go through `semver`. For hive-mind, replace `/^>=\s*(\d+\.\d+\.\d+)$/` with `semver.satisfies(target, range)` or `semver.intersects`. This is covered by F5 itself; no separate issue is needed.
5. **F8: a "handled = `::notice`" convention.** Expected skips are reported as notices (`release.yml:791-793` for Codecov, `:1592` for Pages), and the template's scripts contain no `❌`. hive-mind could adopt the same rule and lint for `❌`/`::error` on fallback paths. The template breaks this rule itself in S2.
6. **F2: full-state document checks.** The header of `scripts/check-required-docs.sh` explains why it checks the whole tree ("a diff review reliably misses a deleted CONTRIBUTING.md or a gutted README"). hive-mind's language-sync check would avoid F2 if it ran on the full tree. Caveat: the template still gates that job on a diff (S1), so copy the check, not the gating.

Not transferable: the template has nothing for F6 (no `trap-caching` guard) or F1 (hooks are not enforced in CI) that hive-mind lacks.
