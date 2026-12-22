# js-ai-driven-development-pipeline-template vs hive-mind F1–F8

Template audited: `link-foundation/js-ai-driven-development-pipeline-template`, main at `8e72538d579d904aff818c2447fb3c2413d3a989` (shallow clone at `/tmp/template-compare/js-repo`). Research was read-only: no pushes, issues or comments.

CI on template main at this SHA:
- Push runs on 2026-11-21: `Security` 44856544325 passed and `Workflows` 44856544304 passed. `Checks and release` 44856544334 failed in Release Preflight (no `NPM_TOKEN` for the first publish). `Example app` 44856544333 failed because Pages is not enabled. These failures are specific to the template repository and are not F1–F8. The Pages failure is tracked by open #312.
- Scheduled `Security` runs 45230018196 (11-23) and 46487221563 (11-30) passed. Both ran before GHSA-ghv9-86vm-4v8m was published on 2026-12-01.

---

## Shared defects

### 1. (F3) `npm audit` gate goes red on GHSA-ghv9-86vm-4v8m (cross-spawn 7.0.6, critical) and a new minimatch advisory (high)

No template issue covers this yet. Searches for `cross-spawn`, `GHSA-ghv9-86vm-4v8m` and `minimatch` returned nothing open; #279 and #307 are closed older advisories.

**Evidence**
- `package.json:72` pins `"command-stream": "2.4.0"` (devDependency). command-stream pins `cross-spawn` exactly to `7.0.6`, and so do all versions through the latest 3.0.0 (`npm view command-stream@3.0.0 dependencies.cross-spawn` → `7.0.6`).
- `package-lock.json:1138-1140` locks `node_modules/cross-spawn` to `7.0.6`.
- `examples/universal-app/package-lock.json:2847-2848` also locks `cross-spawn` `7.0.6`, reached through `builder-util`, `@malept/cross-spawn-promise` and `@ionic/utils-subprocess` (all `^7.0.x`).
- `deno.lock:483` locks `cross-spawn@7.0.6` too. npm audit does not check `deno.lock`.
- `package.json:104-107` and `examples/universal-app/package.json:78` set the scoped override `"minimatch@>=7 <11": "^11.0.4"`. That range still resolves inside `11.0.0–11.0.6`, which GHSA-cf2h-pxjq-68xw (high, published after 11-30) marks vulnerable. GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75 (both moderate) cover `<=11.0.7`.
- `.github/workflows/security.yml:125-157` runs a matrix over `.`, `examples/universal-app` and `.github/actions/artifact-transport` with `AUDIT_LEVEL: high`. `scripts/npm-audit-report.mjs:274` runs `npm audit --package-lock-only --json` without `--omit=dev`, so dev-only chains count.
- Running the template's own gate locally (`AUDIT_LEVEL=high node scripts/npm-audit-report.mjs`) exits 1 in all three directories:
  - `.`: "4 advisory(ies); 2 fail this job" (cross-spawn critical, with no non-breaking fix; minimatch high).
  - `examples/universal-app`: "5 advisory(ies); 2 fail this job".
  - `.github/actions/artifact-transport`: "4 advisory(ies); 1 fail this job" (minimatch high).
- `npm audit --package-lock-only --omit=dev` reports 0 vulnerabilities for `.` and `examples/universal-app`, so the exposure is dev and build tooling only. `artifact-transport` still fails with `--omit=dev` (minimatch high, glob moderate).
- Open #328 notes that a red audit does not block release or publication, so releases would continue during this window.

**Minimal reproduction** (no install needed)
```bash
git clone --depth 1 https://github.com/link-foundation/js-ai-driven-development-pipeline-template t && cd t
npm audit --package-lock-only            # cross-spawn 7.0.0 - 7.0.6 critical; minimatch high
AUDIT_LEVEL=high node scripts/npm-audit-report.mjs; echo $?   # 1
(cd examples/universal-app && npm audit --package-lock-only)
```

**Workaround**
Add an npm override for the root lockfile. `npm audit fix` alone cannot fix it, because it proposes `--force` and a downgrade to command-stream@1.0.0. For `examples/universal-app`, a plain `npm audit fix --package-lock-only` moves cross-spawn to 7.1.x.

**Suggested fix** (verified in a scratch copy: `npm install --package-lock-only` followed by `npm audit` reports "found 0 vulnerabilities", with cross-spawn resolved to 7.1.2)
```jsonc
// package.json and examples/universal-app/package.json
"overrides": {
  "cross-spawn": "^7.1.0",
  "minimatch@>=7 <=11.0.7": "^11.0.8",   // replaces "minimatch@>=7 <11": "^11.0.4"
  "glob@>=9 <=14.0.1": "^14.0.2"
}
```
- Apply the same minimatch bump in `.github/actions/artifact-transport/package.json`.
- Regenerate `deno.lock`.
- Upstream: ask command-stream to depend on `cross-spawn` `^7.1.0` instead of the exact `7.0.6`, then drop the override.

---

### 2. (F6) Scheduled CodeQL run re-analyses an unchanged main SHA and collides with an existing TRAP-cache key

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

---

### 3. (F1 + F2 class) Change detection on a main push looks only at the last commit, so a red main turns green while the defect is still there

**Already tracked:** open #326 ("Docs-only main push can report green while the preceding failed test remains") and open #315 ("CI can skip required checks for cumulative changes…"). The reproduction below suits a comment on #326 rather than a new issue.

The template has no translated READMEs, so the language-sync check itself (F2) does not apply. The same false negative does apply to the lint/Prettier and docs gates.

**Evidence**
- `scripts/detect-code-changes.mjs:295-305` handles push events without checking whether the previous head was green, and ignores `GITHUB_BEFORE_SHA`:
  ```js
  if (mergeCommit) { … execGit(['diff', '--name-only', 'HEAD^1', 'HEAD']) … }
  console.log('Comparing HEAD^ to HEAD');
  return splitChangedFiles(execGit(['diff', '--name-only', 'HEAD^', 'HEAD']));
  ```
  The `previousHeadWasTested()` widening at lines 177-262 applies only to `pull_request`.
- The `lint` job, which runs the whole-repo `npm run format:check` (`release.yml:231-236`, `:284`), runs only if `docs-changed || any-code-changed`.
- The `validate-docs` job runs only if `docs-changed` (`release.yml:468-469`).
- Paths under `.changeset/`, `examples/`, `experiments/`, `docs/case-studies/` and `dev/log/` count as neither docs nor code (`scripts/detect-code-changes.mjs:42-48`).
- `scripts/check-pipeline-status.sh:41` treats `skipped` as success.
- Main is unprotected: `gh api repos/<repo>/branches/main -q .protected` → `false`, and `rules/branches/main` → `[]`. A web edit bypasses husky (`.husky/pre-commit`: `npx lint-staged`), exactly as in hive-mind F1.

**Minimal reproduction** (local, on a scratch copy)
```bash
git clone -q <clone> repro && cd repro
printf '\n#  Bad   heading\n' >> README.md && git commit -qam "web edit"          # F1: unformatted README
echo x > examples/note.txt && git add examples/note.txt && git commit -qm "follow-up"
npx prettier@3.7.4 --check README.md            # exit 1
GITHUB_EVENT_NAME=push GITHUB_BEFORE_SHA=$(git rev-parse HEAD~2) GITHUB_AFTER_SHA=$(git rev-parse HEAD) \
  GITHUB_OUTPUT=/dev/stdout node scripts/detect-code-changes.mjs
# -> "Comparing HEAD^ to HEAD", changed: examples/note.txt, docs-changed=false, any-code-changed=false
```
With this output, lint and validate-docs are skipped and Pipeline Status is green while README.md is unformatted. The false green appears both when the two commits are pushed together and when the second push follows a red first push.

**Workaround**
Re-run the full checks with `workflow_dispatch` (the lint condition includes `workflow_dispatch`) after any red main push. Alternatively, require PRs to main with a ruleset; `scripts/land-via-pull-request.mjs` already keeps release automation working under such a rule.

**Suggested fix**
This is what hive-mind's `scripts/detect-code-changes.mjs` now does (`getPushChangedFiles` / `lastGreenPushAncestor`):
1. For push events, diff `GITHUB_BEFORE_SHA..GITHUB_AFTER_SHA`, not `HEAD^..HEAD`.
2. Keep that push range only if the `before` SHA has a successful `event=push` run of the same workflow.
3. Otherwise, widen the diff to start from the newest ancestor with a successful push run (`/actions/workflows/<file>/runs?branch=main&event=push&status=success`).
4. If nothing can be verified, fall back to all tracked files.

---

## Not affected

- **F1** (unformatted README on main): `npx prettier@3.7.4 --check .` at 8e72538 reports "All matched files use Prettier code style!". A README edit sets `docs-changed`, so the first offending push would fail lint. The follow-up false green is covered under shared defect 3.
- **F2** (language-sync check itself): the template has no `README.ru/zh/hi.md` and no language-sync script. Only the diff-gating class applies (shared defect 3).
- **F4** (freshness gate warnings): the template has no dependency-freshness gate, so the gate defect cannot occur. Stale exact pins do exist undetected: `command-stream` 2.4.0 (latest 3.0.0) and `lino-arguments` 0.4.0 (latest 0.4.1). There is no `.github/dependabot.yml` (open #317 notes this). Its closest equivalent is `scripts/check-deprecated-packages.mjs`, which checks deprecations, not staleness.
- **F5** (`||` engines ranges): no engines or semver range parser exists. Searches for `engines`, `satisfies`, `intersects`, `minimumNode` and `>=\s` in `scripts/` and `.github/` found nothing. `package.json:66-67` declares `"node": ">=20.0.0"`, which nothing parses.
- **F7** (download-artifact@v8 DEP0005): no workflow uses `actions/download-artifact` or `actions/upload-artifact` (no matches in `.github/`). All transfers go through `./.github/actions/artifact-transport`, which wraps `@actions/artifact` 6.3.1 and extracts with zip.js because "unzip-stream constructs deprecated `Buffer` instances" (its README). No `DEP0005` or `DeprecationWarning` appears in the logs of the five main runs checked. Fixed via template issue #133 (closed).
- **F8** (❌ on a handled fallback): the only `❌` is `scripts/format-release-notes.mjs:180`, which is a real fatal followed by `process.exit(1)`. Handled fallbacks log as `::notice::` (`scripts/push-main-with-rebase-retry.mjs:132,165,199`, `scripts/recheck-broken-links.mjs:360`). `scripts/bootstrap-dependencies.mjs:81` uses `::error::` only on a path that then exits 1.

---

## Best practices hive-mind could adopt

The template has these and hive-mind's `.github/workflows` and `scripts` do not; each is tied to the defect it would help with.

1. **F7 – stop using `actions/download-artifact@v8`.**
   - The template's `.github/actions/artifact-transport/` composite action (`action.yml`, `index.mjs`, `extract.mjs`, locked `package-lock.json`) keeps `@actions/artifact` for transport and digest checks but extracts with zip.js, so no `Buffer()` deprecation.
   - hive-mind still uses `actions/download-artifact@v8` at `release.yml:688,813,1053,1178` and `formal-ai-draft.yml:170`.
   - Lighter option: wait for upstream actions/download-artifact#484.
   - Template issue: #133 (closed, implemented).
2. **F7 / general – fail CI on runtime deprecations instead of only seeing them in logs.**
   - The template's `Artifact Transport Regression` job (`workflows.yml:177-245`) runs a real upload/download round trip with `NODE_OPTIONS: --pending-deprecation --throw-deprecation`, and runs `node --pending-deprecation --throw-deprecation scripts/check-artifact-archive.mjs`.
   - hive-mind has no `--throw-deprecation` gate anywhere.
   - Template issue: #275 (closed).
3. **F7 / F4 – one ref per action across all workflows.**
   - `tests/action-versions.test.js` asserts every workflow and composite action uses the same ref for a given action.
   - When hive-mind bumps or replaces download-artifact, this keeps all five uses on one ref.
   - hive-mind has no such test (no matches for `action-versions` or "one ref per action").
   - Template issue: none needed (implemented).
4. **F3 / F4 – audit every committed lockfile and flag fixable advisories on the schedule.**
   - `security.yml:125-164` runs a per-lockfile matrix.
   - `scripts/npm-audit-report.mjs` annotates every advisory (`::warning` plus a step-summary table) and fails at `high`. On `schedule` it also fails at `moderate` when a non-breaking `npm audit fix` exists (`AUDIT_FIXABLE_LEVEL`).
   - `scripts/check-deprecated-packages.mjs` checks live npm deprecations for each lockfile and fails on schedule (`DEPRECATED_FAIL`).
   - hive-mind audits only the root lockfile at `--audit-level=high` with an exceptions file. It has no deprecation scan and no "fixable moderate" signal, which would have surfaced the minimatch and glob advisories before they reached high.
   - Template issues: #279 and #307 (closed, implemented).
5. **F8 – log level convention for handled fallbacks.**
   - Template scripts emit `::notice::` for expected or handled outcomes and reserve `::error::` and `❌` for paths that exit non-zero (`push-main-with-rebase-retry.mjs:132,165,199`).
   - hive-mind's `npm-install-with-retry.mjs:80` and `preinstall-use-m-packages.mjs:80,114` print `❌ giving up …` even when the caller then falls back successfully.
   - Template issue: none (implemented).

hive-mind is already ahead of the template on F2 (last-green-ancestor push range), F4/F5 (freshness gate with full engines-range parsing), and the CodeQL result gate. Those are candidates to upstream into the template: shared defect 3 corresponds to template #326/#315, and shared defects 1 and 2 have no template issue yet.
