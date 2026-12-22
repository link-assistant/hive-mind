# cpp-ai-driven-development-pipeline-template vs hive-mind defects F1-F8

Template: `link-foundation/cpp-ai-driven-development-pipeline-template`, audited at main
`c1c60fb39ee5d697eef6875a61e2ae61cf4ecdfa` ("chore: release v0.2.10", 2026-11-23), shallow clone
in `/tmp/template-compare/cpp-repo`. Read-only research: nothing was built, pushed, or filed.

Main CI runs checked: Security `45109182824` (push, 5fd579cc6), `45230426874` and `46487710419`
(schedule, c1c60fb39). CI/CD Pipeline, Docs, Links and Workflows runs on main were all green. Security on
main is red on every run, but only because `Full Native Dependency Audit` reports
"Native audit INCOMPLETE: configure repository secret CONAN_AUDIT_PROVIDER_TOKEN_CONANCENTER"
(annotation on check run `142091641118`). That is a configuration gap that needs a maintainer, the same
class as F9/F10, and it is not one of F1-F8.

---

## Shared defects

### 1. (F6 analogue, latent) Scheduled, manual or re-run CodeQL on an unchanged main SHA will try to re-save an existing TRAP cache key

**Evidence**

`.github/workflows/security.yml:10-17` runs the workflow on push, schedule and manual dispatch:

```yaml
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened]
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:
```

`.github/workflows/security.yml:63-68` initializes CodeQL without a `trap-caching` input, so the
action's default applies (TRAP caching on for C/C++ on GitHub-hosted runners):

```yaml
      - name: Initialize CodeQL
        uses: github/codeql-action/init@33d7b85da1a04171e211befe2c739303b9a4c066 # v4.39.3
        with:
          languages: ${{ matrix.language }}
          build-mode: ${{ matrix.build-mode }}
          queries: security-extended,security-and-quality
```

The run logs show the cache key is `codeql-trap-1-<bundle>-cpp-<sha>`. It depends only on the CodeQL
bundle version and the commit:

- run `45230426874` (schedule, 2026-11-23): `Enabling TRAP caching for C/C++.` ...
  `Uploading TRAP cache to Actions cache with key codeql-trap-1-2.27.5-cpp-c1c60fb39ee5d697eef6875a61e2ae61cf4ecdfa`
- run `46487710419` (schedule, 2026-11-30): `Uploading TRAP cache to Actions cache with key codeql-trap-1-2.27.6-cpp-c1c60fb39ee5d697eef6875a61e2ae61cf4ecdfa`

The cache already exists. This query

`gh api repos/link-foundation/cpp-ai-driven-development-pipeline-template/actions/caches --jq '.actions_caches[]|select(.key|startswith("codeql-trap"))|.key'`

returns `codeql-trap-1-2.27.6-cpp-c1c60fb39ee5d697eef6875a61e2ae61cf4ecdfa` (refs/heads/main, created 2026-11-30T18:47:10Z).

The warning has not shown up yet only because the bundle moved from 2.27.5 to 2.27.6 between the two
scheduled runs, so the second run produced a new key. The next run that analyses c1c60fb39 again with
bundle 2.27.6 will hit the same key. That includes the next weekly schedule if main has not moved, any
`workflow_dispatch`, and any "Re-run all jobs". Main's Security run is permanently red because of the
native audit, which makes re-runs likely. On that run the codeql-action post step will log
`##[warning]Failed to save: Unable to reserve cache with key codeql-trap-...`. hive-mind already logs
exactly this warning (F6).

**Minimal reproduction** (in a fork or disposable copy of the template, with main unchanged)

```bash
gh workflow run security.yml --repo <fork> --ref main      # 1st analysis of SHA X saves codeql-trap-...-cpp-X
# wait for it to finish, then:
gh workflow run security.yml --repo <fork> --ref main      # 2nd analysis of the same SHA X
gh run view <second-run-id> --repo <fork> --log | grep -E 'Uploading TRAP cache|Failed to save|Unable to reserve'
```

**Workaround**

Delete the existing entry before re-running:
`gh cache delete codeql-trap-1-2.27.6-cpp-<sha> --repo <repo>`. Or ignore the warning, which does not
affect results.

**Suggested fix** (`security.yml`, Initialize CodeQL step)

```yaml
        with:
          languages: ${{ matrix.language }}
          build-mode: ${{ matrix.build-mode }}
          queries: security-extended,security-and-quality
          # Only the first push/PR analysis of a SHA may write the TRAP cache; schedule,
          # workflow_dispatch and re-runs re-analyse a SHA whose key already exists.
          trap-caching: ${{ (github.event_name == 'push' || github.event_name == 'pull_request') && github.run_attempt == '1' }}
```

Add an assertion to `scripts/tests/test_workflows.py` that every `github/codeql-action/init` step in a
workflow with a `schedule:` or `workflow_dispatch:` trigger sets `trap-caching:`.

No existing issue: `gh issue list --state all --search trap` and `--search codeql` return only #5, #7,
#15 and #16, none of which is about TRAP caching.

---

### 2. (F2 analogue) Whole-tree checks on main are skipped on any push whose diff misses their inputs, so a red main turns green while the defect remains

**Evidence**

`scripts/check-required-docs.sh` itself checks the full state of the tree (`check-required-docs.sh:7-12`:
"a diff review reliably misses a deleted CONTRIBUTING.md or a gutted README"). The job that runs it
only runs when the push diff touches docs, `.github/workflows/release.yml:100-108`:

```yaml
  validate-docs:
    name: Validate Documentation
    ...
    needs: [detect-changes]
    if: needs.detect-changes.outputs.docs-changed == 'true'
```

`lint` (clang-format, clang-tidy, cppcheck, file-size), `test`, `sanitizers` and `script-tests` are
gated the same way on `any-code-changed` (`release.yml:298, 387, 495, 540`), and coverage is gated on
`cpp-changed` (`release.yml:587`). On push events the diff range is `before..HEAD`
(`scripts/detect_code_changes.py:110-117`):

```python
    before = os.environ.get("GITHUB_EVENT_BEFORE", "")
    if before and before != ZERO_SHA:
        try:
            _ensure_commit(before)
            return cp.git("diff", "--name-only", before, "HEAD").splitlines()
```

After a failing push, `before` is the failing SHA, so the next push compares only its own files. The
aggregate gate treats `skipped` as success (`scripts/check-pipeline-status.sh:35-40` only selects
`failure` and `cancelled`), so the run is green. This is the same false negative as hive-mind F2, where
the language-sync check only sees the latest diff: main shows red, then green, and README is still
broken.

There is no instance of this in the template's main history yet. All CI/CD Pipeline push runs from
2026-11-13 to 2026-11-23 were green.

**Minimal reproduction** (fork or disposable copy)

```bash
sed -i '/^## License$/d' README.md
git commit -am "docs: drop License heading" && git push            # CI/CD Pipeline: Validate Documentation FAILS
printf '# no-op\n' >> .github/dependabot.yml                       # code-only (.yml), not docs
git commit -am "chore: no-op" && git push                          # validate-docs SKIPPED -> Pipeline Status green
gh run list --repo <fork> --workflow release.yml --branch main --limit 2
bash scripts/check-required-docs.sh                                # still fails: README.md missing '## License'
```

You can check the classification offline:
`python3 -c 'import sys; sys.path.insert(0,"scripts"); import detect_code_changes as d; print(d.classify([".github/dependabot.yml"]))'`
prints `docs-changed: False`.

**Workaround**

After any red main run, re-run that workflow with `workflow_dispatch`. Lint runs ungated on dispatch.
`validate-docs` has `if: docs-changed == 'true'` and no dispatch exception, so run
`bash scripts/check-required-docs.sh` locally.

**Suggested fix**

- On `push` to the default branch, do not diff-gate cheap whole-tree checks. `validate-docs` takes seconds:

  ```yaml
    if: github.event_name != 'pull_request' || needs.detect-changes.outputs.docs-changed == 'true'
  ```

  This also makes the job run on `workflow_dispatch`.
- For the expensive gated jobs (`lint`, `test`), compute the push range from the last green main
  commit instead of `github.event.before`. For example, query
  `gh run list --workflow release.yml --branch main --status success --limit 1 --json headSha` and diff
  `<last-green-sha>..HEAD`. Alternatively, run them unconditionally on the scheduled or default-branch path.
- Add a regression test in `scripts/tests/test_pr_checks.py` with a failing commit followed by an
  unrelated one.

Related but different: issue #22 (requirements files were not classified as code) and issue #45
(concurrency cancels main checks). Neither covers diff-only gating after a red main. No issue exists for
`docs-changed`.

---

## Not affected

- **F1 (Prettier on README after web edits):** not affected. No markdown formatter gate exists. The
  lint job checks only C/C++ (`scripts/lint_cpp.py:91-96`, `clang-format --dry-run --Werror` on tracked
  sources). Side note: the `.pre-commit-config.yaml` hygiene hooks (trailing-whitespace,
  end-of-file-fixer, check-yaml) never run in CI. `grep -rn pre-commit .github/workflows` finds nothing.
  So web edits skip those hooks silently instead of failing.
- **F3 (cross-spawn <7.1.0, GHSA-ghv9-86vm-4v8m):** not affected. The only npm tree is secretlint
  13.1.0 (`package.json`). `npm audit --package-lock-only` gives "found 0 vulnerabilities", and
  `npm ls cross-spawn --package-lock-only` gives `(empty)`. Caveat: `npm audit` runs only in the
  `secrets-scan` job of `release.yml:229-232` (push/PR). The scheduled `security.yml` audits pip
  (`:94-130`) and native dependencies (`:132-180`) but not npm, so a newly published npm advisory would
  surface only on the next push.
- **F4 (dependency freshness gate):** not affected. There is no freshness gate. Updates come through
  Dependabot with a 7-day cooldown (`.github/dependabot.yml:7-56`) plus
  `.github/workflows/dependabot-health.yml`.
- **F5 (compound version ranges like `a || b || >=c`):** not affected. No engines or range parsing
  exists. `cpp_project.parse_semver` (`scripts/cpp_project.py:234-238`) only parses the project's own
  `MAJOR.MINOR.PATCH` and raises on anything else by design. The only range is
  `package.json` `"node": ">=26.13.1"`, which no script reads.
- **F7 (`actions/download-artifact@v8` DEP0005):** not affected. download-artifact is not used. Only
  `actions/upload-artifact@cf430e0… # v7.0.2` appears (`docs.yml:104`, `release.yml:727`,
  `security.yml:88,126,179`). `DeprecationWarning` appears in none of the three main Security run logs.
- **F8 (handled fallback logged with ❌ / ::error):** not affected. There is no `❌` anywhere in
  `scripts/` or `.github/`. Intermediate retries use `::warning` and `::error` comes only after the last
  attempt fails (`scripts/simulate-fresh-merge.sh:56-61`). Recovered links are reported as `::notice`
  (`scripts/recheck_broken_links.py:286-290`). The fallback in `detect_code_changes.py:119` uses
  `cp.warning`. The only handled-fallback warning in the logs comes from upstream codeql-action
  ("Cannot build an overlay-base database because build-mode is set to manual ... Falling back", runs
  45109182824 and 45230426874), and it is a warning, not an error.

---

## Best practices hive-mind could adopt

1. **Full-state documentation assertion, not diff review (prevents F2).** `scripts/check-required-docs.sh`
   holds a table of required files and their `## Section` headings and checks the whole tree. It is
   tested in `scripts/tests/test_check_required_docs.py`. In hive-mind, `tests/test-docs-language-sync.mjs`
   is driven by the detect-changes range (`scripts/detect-code-changes.mjs:55, 265`). Adding a full-tree
   mode would close F2. That mode would check every `README.<lang>.md` section and heading parity
   against `README.md` on every main push, without depending on the diff. Do not copy the template's
   `docs-changed` gating, which has the defect above. Existing hive-mind issue: none found
   (`--search "language sync full"` and `--search "required docs sections"` returned nothing relevant).
2. **Annotation-level discipline for retries and fallbacks (prevents F8).**
   - Each failed attempt gets `::warning` ("attempt i of N; retrying").
   - A successful fallback gets `::notice`.
   - `::error` comes only after the last attempt fails.

   See `scripts/simulate-fresh-merge.sh:46-62` and `scripts/recheck_broken_links.py:286-290`. hive-mind
   could adopt the rule "no `❌` or `::error` before a fallback is attempted" and enforce it with a grep
   test over `scripts/*.mjs` and `scripts/*.sh`. Existing hive-mind issue: none found
   (`--search "fallback error marker"` and `--search "::notice retry"`).
3. **Hash-pin first-party actions and enforce it with a test (limits F6/F7 drift).** The template pins
   every action, including `actions/*` and `github/codeql-action/*`, to a 40-hex SHA. It enforces this
   with `scripts/tests/test_workflows.py:133-146` (`test_third_party_actions_are_pinned_by_hash`,
   `test_pin_policy_has_no_namespace_exemptions_and_dependabot_is_enabled`) and zizmor `'*': hash-pin`.
   hive-mind exempts `actions/*` and `github/*` as `ref-pin` (`.github/zizmor.yml:35-36`), so
   `actions/download-artifact@v8` (7 uses) and `github/codeql-action/*@v4` change under it without a PR.
   With hash pins, the v8 bump would have been a reviewable Dependabot PR whose logs show DEP0005, and
   download-artifact could be held at v7 until actions/download-artifact#484 is fixed. This reverses a
   deliberate hive-mind policy, so it needs a decision from the maintainers. Existing hive-mind issue:
   none found (`--search "hash pin"` and `--search "pin actions SHA"` returned unrelated results).
4. **Workflow policy tests could enforce the F6 fix.** The template's `test_workflows.py` style asserts
   invariants over workflow YAML, for example `test_cpp_codeql_uses_the_real_build_instead_of_inferred_compiler_flags`
   at `:225`. hive-mind already has the equivalent (`scripts/workflow-lint.lib.mjs`, `tests/ci-*.test.mjs`).
   When F6 is fixed, add an assertion that every `github/codeql-action/init` step in a scheduled or
   dispatchable workflow sets `trap-caching`. Neither repo has this yet.
