> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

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

