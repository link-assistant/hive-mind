> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

No template issue covers this yet. Searches for `TRAP`, `trap-caching` and `Failed to save` found nothing relevant. #297 (closed) dealt with PR caches evicting main's caches, which is a different problem.

**Evidence**
- `.github/workflows/security.yml:3-10` triggers on `push: [main]`, `pull_request`, `schedule: cron '0 6 * * 1'` and `workflow_dispatch`.
- `.github/workflows/security.yml:46-50`:
  ```yaml
  - name: Initialize CodeQL
    uses: github/codeql-action/init@v4
    with:
      languages: ${{ matrix.language }}
      config-file: ./.github/codeql/codeql-config.yml
  ```
  There is no `trap-caching:` input, so the action's default (feature-flagged) behaviour applies. Apart from comments and the artifact step, this job is the same as hive-mind's.
- TRAP caching is now active in the template. The 2026-11-30 scheduled run (46487221563, job 142089912366, CodeQL 2.27.6) logs:
  `Found 1 languages that support TRAP caching` / `Analyzing default branch. Skipping downloading of TRAP caches.` / `Uploading TRAP cache to Actions cache with key codeql-trap-1-2.27.6-javascript-8e72538d579d904aff818c2447fb3c2413d3a989`.
- That cache entry exists: `gh api repos/<repo>/actions/caches?key=codeql-trap` returns `codeql-trap-1-2.27.6-javascript-8e72538… refs/heads/main created 2026-11-30T18:43:13Z`.
- The key is derived only from the commit SHA. Default-branch runs never restore it, so they never refresh it, but every run still tries to save it. The next run on the same main SHA will hit the same reserve failure hive-mind logged: `##[warning]Failed to save: Unable to reserve cache ... another job may be creating this cache`. That includes the next weekly schedule or a manual dispatch, unless a push changes main first or the cache is evicted.
- The 11-21 push run and the 11-23 schedule run on the same SHA did not collide only because TRAP caching was not yet enabled then. Their logs show `No externs trap cache found` and no TRAP upload.
- The template's main changes rarely, so the weekly schedule usually re-analyses an already-analysed SHA. This collision will recur.

**Minimal reproduction** (maintainer, while main is still at 8e72538)
```bash
gh workflow run security.yml --repo link-foundation/js-ai-driven-development-pipeline-template --ref main
# then, in the "CodeQL (javascript-typescript)" job log:
gh run view <id> --log | grep -E 'Uploading TRAP cache|Failed to save'
```

**Workaround**
Ignore the warning. Analysis and results are unaffected; only the cache upload fails.

**Suggested fix**
```yaml
- name: Initialize CodeQL
  uses: github/codeql-action/init@v4
  with:
    languages: ${{ matrix.language }}
    config-file: ./.github/codeql/codeql-config.yml
    # A scheduled run re-analyses an unchanged default-branch SHA whose
    # TRAP-cache key (codeql-trap-1-<ver>-<lang>-<sha>) already exists.
    trap-caching: ${{ github.event_name != 'schedule' }}
```
To also cover `workflow_dispatch`, use `trap-caching: false` (the template's JS analysis takes about 20 s). Add a policy test in `tests/security-workflow.test.js` so the input cannot be dropped silently.

