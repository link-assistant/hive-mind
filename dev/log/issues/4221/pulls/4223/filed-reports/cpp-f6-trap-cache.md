> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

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

