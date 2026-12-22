> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.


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

