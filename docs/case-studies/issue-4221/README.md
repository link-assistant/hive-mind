# Case study: false positives, false negatives, warnings and errors in CI/CD (issue #4221)

Issue: [#4221](https://github.com/link-assistant/hive-mind/issues/4221).
Implementation: [PR #4223](https://github.com/link-assistant/hive-mind/pull/4223).
Research date: 2026-12-01 UTC. Evidence: [`dev/log/issues/4221/pulls/4223`](../../../dev/log/issues/4221/pulls/4223/README.md).
Previous round: [issue #4149](../issue-4149/README.md) (PR #4150).

## Requirements

| #   | Requirement (issue text)                                                                 | Where it is addressed                                                                           |
| --- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| R1  | Find and fix every false positive, false negative, warning and error in CI/CD            | Findings F1–F19 below                                                                           |
| R2  | Compare the CI/CD file tree with the js, python, rust and cpp templates; reuse what fits | [Template comparison](#template-comparison)                                                     |
| R3  | Report the shared defects to the templates and upstream, with repro, workaround and fix  | [Template comparison](#template-comparison), [Upstream](#upstream)                              |
| R4  | Follow `docs/CI-CD-BEST-PRACTICES.md`                                                    | A regression test for every fix; principles 1, 8, 15 and 17 extended in 4 languages             |
| R5  | Collect logs into `dev/log/issues/4221/pulls/4223`; timeline; root causes; online facts  | This file and the evidence folder                                                               |
| R6  | Debug output where data is missing (off by default)                                      | Not needed: every finding has its cause in the logs. F2's lookup logs the endpoint it asked     |
| R7  | Apply each fix everywhere it applies; do everything in one pull request                  | F4: 5 Dockerfiles and 3 sources; F7: 8 call sites in 4 files; F11: every committed npm lockfile |

## Timeline (UTC)

| When             | Event                                                                                                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-20 14:36 | Dependabot opens #4105 (sanitizer and Sentry). `main` later moves on, so the branch conflicts.                                                                                                                         |
| 2026-11-29 10:33 | Two web edits of `README.md` on `main` (5b5d2481e, 1f9b785da). Runs 46252942610 and 46253027507 fail `lint` (Prettier) and `validate-docs` (`README changed only README.md; also update README.zh.md, …`) (F1).        |
| 2026-11-29 12:04 | Merge 2f080d060. Run 46260380569 fails `lint` again, but `validate-docs` passes: `detect-changes` compared `HEAD^ to HEAD`, a range without `README.md` (F2). The same run warns `Dependency freshness: 8 stale` (F4). |
| 2026-11-29 14:07 | The native Codex jobs of 46260380569 print `[DEP0005] DeprecationWarning: Buffer() is deprecated` from `actions/download-artifact@v8` (F7).                                                                            |
| 2026-11-29 19:48 | Formal AI Draft 46301762870 logs `❌ gh-upload-log failed (log, attempt 1/3)`, then the next attempt succeeds (F8). The job ends with `Finished without changes` (exit 5, by design). 46366281694 repeats both.        |
| 2026-11-30 14:33 | Scheduled cleanup 46440068684 warns `1384 fixture branch(es) retained by a repository rule` (F10).                                                                                                                     |
| 2026-11-30 18:58 | Scheduled Security 46489682104 analyses the unchanged 2f080d060 and warns `Failed to save: Unable to reserve cache with key codeql-trap-1-2.27.6-javascript-2f080d06…` (F6). Its `npm-audit` reads one lockfile (F11). |
| 2026-12-01 05:40 | Dependabot Health 46584560342 fails: `#4105 7 unfinished "Dependabot is rebasing this PR" banners` (F9).                                                                                                               |
| 2026-12-01       | GHSA-ghv9-86vm-4v8m (cross-spawn < 7.1.2) is published; `npm audit` turns red on the `cross-spawn@7.0.6` that `command-stream` pins exactly (F3).                                                                      |
| 2026-12-01       | Running the freshness gate locally fails on the sanitizer's `engines.node` `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0` (F5).                                                                                                |
| 2026-12-01 18:05 | Formal AI Draft 46709335426 (for #4219) warns `Could not determine token scopes from auth status` (F17).                                                                                                               |
| 2026-12-01 18:38 | Issue #4221 is opened; PR #4223 follows.                                                                                                                                                                               |
| 2026-12-01 18:45 | Formal AI Draft 46717115654 for #4221 (installation token) reports `No pending invitation found` after both listings failed (F16) and echoes raw JSON probes into the log (F15).                                       |
| 2026-12-01 18:48 | The same run's gh-upload-log fails on `Failed to fetch authenticated GitHub username` before the branch fallback publishes the log (F14).                                                                              |
| 2026-12-01 21:32 | Checks and release 46745941209 on this pull request fails `detect-changes`: `Dependency freshness failed: 12 stale` after Sentry 11.22.0 is published (F4 recurrence).                                                 |
| 2026-12-01 22:17 | `test-suites` of 46751943198 fails three test files: two that the F18 and F15 changes touched, and `lint-enforcement-3278`, which exposes the `$(QUIET_PROBE)` blind spot of `require-exec-timeout` (F19).             |

## Findings, root causes and fixes

| #   | Kind           | Where                                                          | Status                             |
| --- | -------------- | -------------------------------------------------------------- | ---------------------------------- |
| F1  | True positive  | `lint`, `validate-docs`: web edits of `README.md` on `main`    | Fixed                              |
| F2  | False negative | `validate-docs` passes on the next push while README is broken | Fixed                              |
| F3  | True positive  | `npm audit`: cross-spawn 7.0.6 (GHSA-ghv9-86vm-4v8m)           | Fixed                              |
| F4  | Warning        | `detect-changes` freshness: 8 stale pins                       | Fixed                              |
| F5  | False positive | Freshness gate cannot read an `\|\|` engines range             | Fixed                              |
| F6  | Warning        | CodeQL TRAP cache save on a scheduled run                      | Fixed                              |
| F7  | Warning        | DEP0005 from `actions/download-artifact@v8`                    | Fixed                              |
| F8  | False error    | `❌` for a gh-upload-log attempt that a retry recovers         | Fixed                              |
| F9  | True positive  | Dependabot Health: #4105 stuck in rebase                       | Blocked (maintainer or Dependabot) |
| F10 | Warning        | Cleanup: 1384 fixture branches cannot be deleted               | Blocked (repository admin)         |
| F11 | False negative | `npm-audit` audits only the root lockfile                      | Fixed                              |
| F12 | False positive | Language sync rejects translations catching up with `main`     | Fixed                              |
| F13 | True positive  | zizmor `self-repository` on the new download call sites        | Fixed                              |
| F14 | False error    | gh-upload-log run under an installation token                  | Fixed                              |
| F15 | Warning        | Raw JSON from read-only `gh` probes in the attached log        | Fixed                              |
| F16 | False negative | `No pending invitation found` after both listings failed       | Fixed                              |
| F17 | Warning        | `Could not determine token scopes` for an installation token   | Fixed                              |
| F18 | False negative | 19 tests parked under `needs-triage` never ran in CI           | Fixed                              |
| F19 | False negative | `require-exec-timeout` skipped every `$(QUIET_PROBE)` call     | Fixed                              |

### F1. True positive: web edits of `README.md` broke `main`

- **Evidence.** `ci-logs/run-46260380569-lint.log.gz` line 4142: `[warn] README.md`,
  `Code style issues found`. `ci-logs/run-46253027507-failed.log.gz` line 8372:
  `README changed only README.md; also update README.zh.md, README…`.
- **Root cause.** The edits were made in the GitHub web editor, which runs no
  hook, and landed on `main` directly. CI caught them; nothing fixed them.
- **Fix.** `README.md` is formatted with Prettier and the same change is made in
  `README.ru.md`, `README.zh.md` and `README.hi.md` (5ca2bb636). Principle 8 now
  says CI, not hooks, is the gate, because web edits bypass hooks.

### F2. False negative: the next push hid the broken README

- **Evidence.** `ci-logs/run-46260380569-detect-changes.log.gz` line 4104:
  `Comparing HEAD^ to HEAD`. `ci-logs/run-46260380569-validate-docs.log.gz` line
  4219: `🎉 Documentation language sync checks passed!`, while README was still
  out of sync. `lint` stayed red only because Prettier checks the whole tree.
- **Root cause.** `scripts/detect-code-changes.mjs` verified the previous head
  only for pull request `synchronize` events (issue #2198). A push compared
  `HEAD^..HEAD`, and `validate-docs` got `github.event.before`, which is the
  failed head 1f9b785da. The language-sync check diffs that range, so a merge
  that did not touch README saw nothing to check.
- **Fix** (2fd7b165f). A push keeps `before..after` only when `before` has a
  successful run of this workflow. Otherwise `lastGreenPushAncestor` asks
  `GET /repos/{repo}/actions/workflows/release.yml/runs?branch=main&event=push&status=success`
  for the newest green ancestor and diffs from there. When nothing can be
  verified, the push range is kept, never anything narrower. `detect-changes`
  publishes the base as `compare-base`, and `validate-docs` uses it as
  `GITHUB_BEFORE_SHA`. Each decision is logged with the endpoint it asked, so no
  extra verbose mode is needed.

### F3. True positive: cross-spawn 7.0.6 (GHSA-ghv9-86vm-4v8m)

- **Evidence.** `npm audit --package-lock-only` reports cross-spawn `<7.1.2`
  (critical). `command-stream` declares `"cross-spawn": "7.0.6"` exactly in every
  version through 3.0.0, so `npm audit fix` can only offer a downgrade.
- **Fix** (c0cbb2582). `overrides` gets `"cross-spawn": "^7.1.2"`; Sentry and
  `agent-commander` are refreshed in the same lock update. The override is
  removed once command-stream relaxes the pin ([Upstream](#upstream)).

### F4. Warning: 8 stale pins

- **Evidence.** `ci-logs/run-46260380569-detect-changes.log.gz` line 4101:
  `Dependency freshness: 8 stale, 0 unresolved`, for example
  `link-cli 3.5.0 -> 3.5.2` at `Dockerfile:47`, `Dockerfile.dind:57` and
  `coolify/Dockerfile:47`.
- **Fix** (e680c42ac). Node 26.14.0, formal-ai 0.358.1, link-cli 3.5.2 and agent
  0.27.4 in every Dockerfile, in the runtime version sources and in their tests.
- **Recurrence on this pull request.** `ci-logs/run-46745941209-failed.log.gz`
  line 38: `Dependency freshness failed: 12 stale, 0 unresolved`, caused by
  Sentry 11.22.0 being published while CI was running. On a pull request the
  gate blocks instead of warning; this is by design (#2264, and the Dependabot
  cooldown is turned off in `.github/zizmor.yml`). The fix bumps
  `@sentry/node` and `@sentry/profiling-node` to `^11.22.0` in `package.json`,
  `package-lock.json` (with their `@sentry/*` dependencies) and
  `tests/test-issue-2187-current-dependency-pins.mjs`.

### F5. False positive: the freshness gate rejected a valid engines range

- **Evidence.** The gate threw
  `Cannot check @link-assistant/sanitizer@2.2.1 Node range ^22.22.2 || ^24.15.0 || >=26.0.0 against 22.22.2`.
- **Root cause.** `scripts/dependency-freshness.lib.mjs` read only `>=X.Y.Z`.
- **Fix** (359ceb0d1). `satisfiesNodeRange` handles `||`, intersections, hyphen,
  caret, tilde and x-ranges, and returns "unresolved" for a range it cannot
  parse, never "compatible". `experiments/issue-4221/node-range.mjs` reproduces it.

### F6. Warning: CodeQL TRAP cache save on an unchanged commit

- **Evidence.** `ci-logs/security-46489682104-codeql-js.log.gz` line 5753:
  `Failed to save: Unable to reserve cache with key codeql-trap-1-2.27.6-javascript-2f080d06…, another job may be creating this cache.`
- **Root cause.** codeql-action's TRAP cache key is the CodeQL version plus the
  commit SHA, and Actions caches are immutable. The push run of 2f080d060 saved
  it, so the weekly scheduled run of the same commit could not.
- **Fix** (6b1fac9df). `trap-caching` is on for pull requests (restore only) and
  for the first push run of a commit (`github.run_attempt == '1'`). Scheduled,
  dispatched and re-run analyses skip it.

### F7. Warning: DEP0005 from `actions/download-artifact@v8`

- **Evidence.** `ci-logs/run-46260380569-native-codex-assemble.log.gz` line 277:
  `(node:2293) [DEP0005] DeprecationWarning: Buffer() is deprecated`.
- **Root cause.** v8 extracts through `unzip-stream`, which calls `Buffer()`
  ([actions/download-artifact#484](https://github.com/actions/download-artifact/issues/484), open).
- **Fix** (5c813fff2). The composite action `.github/actions/download-artifact`
  downloads with `skip-decompress: true` and `digest-mismatch: error`, runs the
  upstream action with `NODE_OPTIONS=--throw-deprecation` (so a new deprecation
  fails the step instead of scrolling past), and extracts with
  `scripts/extract-artifacts.py`. The script keeps v8's layout (flat for a
  `name`, `merge-multiple` or a single match; `<path>/<name>/` otherwise) and
  rejects absolute paths, `..`, links and duplicate names. All 8 call sites use it.
  The single-match flat layout is what upstream does; rust#274 asks the Rust
  template to change it there, and we keep upstream's behaviour on purpose.

### F8. False error: a recovered upload attempt was logged with ❌

- **Evidence.** `ci-logs/formal-ai-draft-46301762870.log.gz` line 8081:
  `❌ gh-upload-log failed (log, attempt 1/3)`; attempt 2 uploads the log.
- **Fix** (fb566f309). `src/log-upload.lib.mjs` logs a failed attempt with ⚠️
  and keeps ❌ for the result after every attempt and fallback has failed.

### F9. True positive: Dependabot pull request #4105 is stuck (maintainer action)

- **Evidence.** `ci-logs/dependabot-health-46584560342.log.gz`:
  `#4105 7 unfinished "Dependabot is rebasing this PR" banners`. `pr-4105.json`:
  open, `CONFLICTING`.
- **Status.** The check is right. #4105 only bumps the sanitizer and Sentry, which
  this pull request already bumps (F3, F4), so Dependabot should close it as
  superseded after the merge. Otherwise a maintainer closes it. Blocked; not
  closed from here.

### F10. Warning: 1384 fixture branches retained (repository admin)

- **Evidence.** `ci-logs/cleanup-46440068684.log.gz` line 318. Ruleset 21204104
  targets `~ALL` with `deletion` and has no bypass actors (`ruleset-21204104.json`).
- **Status.** Unchanged since #4149 (B1): the warning is intended, and only a
  repository admin can exclude the `issue-*` fixture branches. Blocked.

### F11. False negative: only the root lockfile was audited

- **Evidence.** `ci-logs/security-46489682104-npm-audit.log.gz`: one
  `npm audit` call, at the root. The experiment workflows run `npm ci` on three
  more committed lockfiles.
- **Fix** (7af0e0755). The `npm-audit` job audits every
  `git ls-files -- '*/package-lock.json' ':!:docs/**'` with an empty exceptions
  list (the root exceptions file belongs to the root lockfile). Case-study
  snapshots under `docs/` are excluded, and so is the experiment-only
  `Cargo.lock` of `experiments/issue-3785/native-codex/transaction-dependencies`,
  which is built only by its experiment workflow and never shipped.

### F12. False positive: translations catching up with `main` failed the sync check

- **Evidence.** Found while fixing F1 here. Running
  `GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=main node tests/test-docs-language-sync.mjs`
  on a branch that updates only `README.zh.md`, `README.hi.md` and `README.ru.md`
  to match the `README.md` already on `main` failed with
  `README changed only README.zh.md, README.hi.md, README.ru.md; also update README.md`.
- **Root cause.** `tests/test-docs-language-sync.mjs` requires every sibling of a
  language group to change in the same diff. It cannot tell a translation that
  drifts on its own from translations catching up with a sibling that already
  moved ahead at the base.
- **Fix** (e95add952). An unchanged sibling counts as updated when its content
  at the base (layout ignored) differs from its content at the last commit that
  touched each changed sibling. A translation-only edit with nothing ahead still
  fails. Both cases are tested in a fixture repository.

### F13. True positive: zizmor `self-repository` on the new call sites

- **Evidence.** `ci-logs/workflows-46734275868-zizmor.log.gz` lines 300–303
  (run 46734275868 on 7af0e0755): `self-repository` at `action.yml:6`,
  `native-codex-build.yml:153` and `:191`, then exit code 12.
- **Fix** (d65e9e5f8). The per-file ignore from #2198 (actionlint cannot parse
  `$/`) now lists both; each runs after a checkout. zizmor 1.33.1 reports no
  findings locally.

### F14. False error: gh-upload-log under an installation token

- **Evidence.** `ci-logs/formal-ai-draft-46717115654.log.gz` lines 4620–4669
  (run 46717115654, the Formal AI draft for #4221): `❌ gh-upload-log failed
(log, attempt 1/3)`, a gist `403`, then `Failed to fetch authenticated GitHub
username` with a stack trace from `uploadAsSharedRepo`; line 4672 falls back to
  the pull request branch.
- **Root cause.** The Formal AI workflow forwards a GitHub App installation token
  (`ghs_…`). Such a token cannot create gists or read `/user`, so every
  gh-upload-log strategy is bound to fail; the attempt only adds an error and a
  stack trace to a run that succeeds.
- **Fix.** `isInstallationToken()` in `src/github-write-access.lib.mjs` detects
  `ghs_` tokens; `uploadLogWithGhUploadLog` then publishes on the pull request
  branch directly with an ℹ️ line. Other tokens still run gh-upload-log.
- **Upstream.** [gh-upload-log#47](https://github.com/link-foundation/gh-upload-log/issues/47) (no target repository for tokens without
  `/user`) was resolved by [gh-upload-log#48](https://github.com/link-foundation/gh-upload-log/pull/48), which added `--repository OWNER/REPO`.
  The branch fallback already keeps the log next to the pull request, so no new
  report was filed.

### F15. Warning: raw JSON from read-only probes in the attached log

- **Evidence.** The same log, lines 1155 and 1158
  (`{"admin":false,"maintain":false,…}`), 4580 and 4683 (the full comment JSON
  returned by `gh api …/comments`), and 4587–4605 (the issue JSON, the pull
  request URL and the title echoed by `gh issue view` and `gh pr edit`).
- **Root cause.** command-stream mirrors stdout by default. #2130 introduced
  `QUIET_PROBE`/`quietProbe($)` for read-only probes, but about 47 `gh api` and
  `gh pr|issue view` probes and the tracked-comment POST/PATCH still mirrored.
- **Fix.** Those probes (in 26 files) run through `quietProbe($)` or
  `$(QUIET_PROBE)`, and `postTrackedComment` posts with `mirror: false`. A test
  walks `src/` and fails on a new mirrored read-only `gh` probe.
  `experiments/issue-4221/quiet-gh-probes.py` is the conversion script.

### F16. False negative: `No pending invitation found` after both listings failed

- **Evidence.** The same log, lines 1150–1153: `Could not fetch repository
invitations: Unexpected non-whitespace character after JSON at position 199`,
  the same for organization memberships, then `ℹ️ --auto-accept-invite: No
pending invitation found`.
- **Root cause.** `gh api --paginate` prints one JSON document per page, which
  `JSON.parse` rejects; the error was swallowed and the summary still claimed
  nothing was pending. Under an installation token the endpoints do not apply at
  all.
- **Fix.** `autoAcceptInviteForRepo` skips with an explanation for installation
  tokens, reads the listings with `--paginate --slurp` and `.flat()`, and says
  which listing could not be read (⚠️ when both fail) instead of claiming that
  nothing is pending. Tests cover the skip, the failure message and a match on
  page 2.

### F17. Warning: `Could not determine token scopes` for an installation token

- **Evidence.** `ci-logs/formal-ai-draft-46709335426.log.gz` line 955 and
  `ci-logs/formal-ai-draft-46717115654.log.gz` line 957: `⚠️  Warning: Could not
determine token scopes from auth status`, in every Formal AI draft.
- **Root cause.** `checkGitHubPermissions` reads the `Token scopes:` line of
  `gh auth status`. Installation tokens (`ghs_`, the Actions `GITHUB_TOKEN`) and
  fine-grained personal access tokens (`github_pat_`) carry permissions, not
  OAuth scopes, so gh prints no such line and the check warned on every run.
- **Fix.** For those tokens the check logs `ℹ️  Token scopes: not applicable …`
  and continues. Classic tokens without a scopes line still warn. A test runs the
  check against a fake `gh` for `ghs_`, `github_pat_` and `gho_` tokens.

### F18. False negative: 19 parked tests never ran in CI

- **Evidence.** f6fabd972 (#1758) moved 19 failing test files into a
  `needs-triage` suite "for follow-up triage". CI runs only `default`
  (`scripts/source-test-profile.mjs`) and `github-integration`
  (`release.yml`), so none of them has run since, and the follow-up never came.
  Run locally, 6 passed and 13 failed.
- **Root causes.** No failure was a regression of the code under test:
  - stale expectations for code that later issues moved or changed on purpose:
    #1741 (context fill instead of peak), #1728, #1901, #1627, #1209, #1516,
    #1931 and #2771;
  - test bugs:
    - `test-solution-summary` and `test-auto-merge-permissions` never awaited
      async tests, so those always passed;
    - `test-merge-changesets-1452` ran in its author's deleted temporary
      directory;
    - a second clone in `test-pr-creation-existing-branch` had no git identity;
    - `test-issue-1706` inherited the session's `CLAUDE_CODE_*` variables;
  - the live GitHub API in `test-auto-merge-permissions` and
    `test-billing-limit-detection`.
    One real gap: the development-log push (#1596) was the only executed
    `git push` without the `2>&1` that #1572 requires.
- **Fix.**
  - Each test now checks the current behaviour, calling the real functions
    where practical, behind a fake `gh` on `PATH` and with local git
    identities. All 19 pass with no network, no token and no global git
    configuration.
  - The development-log push gets `2>&1`, and the `needs-triage` suite is
    removed.
  - A new test fails when a file is only in suites that CI does not run.
- **Follow-up in CI** (`ci-logs/test-suites-143026621242.log.gz`, run
  46751943198). The first CI run with these tests surfaced three failures:
  - `sub-session-size-diagnostics` (CodeQL alert 228) needs the 1706 test to
    fail on inherited values. The 1706 test now keeps them when
    `HIVE_MIND_TEST_KEEP_INHERITED_CLAUDE_ENV=1`, which the diagnostics test sets.
  - The access probe of `installation-token-access-2324` stubbed `$` only as
    a tag, not as `$(options)`, which F15 introduced in
    `checkRepositoryWritePermission`.
  - `lint-enforcement-3278` found a stale baseline; see F19.

### F19. False negative: `require-exec-timeout` skipped `$(QUIET_PROBE)` calls

- **Evidence.** `ci-logs/test-suites-143026621242.log.gz`:
  `require-exec-timeout: src/github.lib.mjs has 1 finding(s), its baseline says 3`
  after F15 added `QUIET_PROBE` to two unbounded `gh api` calls.
- **Root cause.** The rule (#3206, #3278) accepts options passed as a variable
  because it cannot read them. `QUIET_PROBE` is a frozen
  `{ mirror: false, capture: true }`, with no `signal`. Every `$(QUIET_PROBE)`
  `gh`/`git` call was therefore unbounded but not reported: 35 calls in 12 files.
  Four of them run in the Telegram bot: `ghPrView` and `ghIssueView` (the
  `/solve` pre-check), `detectRepositoryVisibility` (`/log`,
  `/terminal_watch`) and the branch listing for a missing `--base-branch`.
- **Fix.**
  - The rule reads `QUIET_PROBE` as options without a signal.
  - The four bot-path calls get `{ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) }`.
    `experiments/issue-4221/command-stream-signal.mjs` shows that command-stream
    stops the process (`code=143 after 503 ms`), and both callers already
    handle a non-zero code.
  - The other 31 calls run only in the solve and review processes. They are
    counted in `eslint-rules/baselines/require-exec-timeout.json` with their
    reasons.
  - `tests/require-exec-timeout-dollar-3278.test.mjs` adds the cases; the
    two violation cases fail without the rule change.

### By design (not defects)

- Formal AI drafts that end with `Finished without changes` (exit code 5), as in
  46301762870 and 46366281694; see [`docs/FORMAL-AI-DRAFTS.md`](../../FORMAL-AI-DRAFTS.md).
- E2E Hello World Matrix is `skipped` unless `vars.ENABLE_REAL_GITHUB_E2E` is set.
- Runs cancelled by `concurrency` because a newer commit arrived (for example
  Security 46252942556).
- Graph Update 42657181071 (2026-11-09 16:40, `ci-logs/graph-update-pip-42657181071.log.gz`)
  ends `"status": "skipped", "reason": "missing manifest files"` for
  `docs/case-studies/issue-3863/raw`: c81723999 had renamed the copied
  `requirements.txt` that morning, so GitHub's dependency graph no longer finds
  a manifest there, and no graph run followed. Its `rehash: warning: skipping
ca-certificates.crt` (line 68) comes from Dependabot's own updater image.
- `@hive-mind-integration` tests (base-branch existence, screen isolation) need a
  real GitHub token or `screen`, so they stay opt-in (`--suite integration`).
- `⚠️  SECURITY WARNING: --attach-logs is ENABLED` in Formal AI drafts: the
  option is chosen on purpose and the warning is the intended reminder.

## Template comparison

Checked at js 8e72538, python 7a05d05, rust 1d29f55, cpp c1c60fb. The audits and
their reproductions are in `dev/log/issues/4221/pulls/4223/template-issues/`.

| Template | Shared defect                                                 | Report                                                                                                                                        |
| -------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| js       | F3: cross-spawn and minimatch advisories                      | [js#330](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/330)                                            |
| js       | F6: TRAP cache on scheduled CodeQL                            | [js#331](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/331)                                            |
| js       | F2: push range `HEAD^..HEAD`                                  | comment on [js#326](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/326#issuecomment-7324274669)         |
| python   | F6: TRAP cache on scheduled CodeQL                            | [python#181](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/181)                                    |
| python   | F1 class: pre-commit hooks never run in CI                    | [python#182](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/182)                                    |
| python   | F2: push range                                                | comment on [python#177](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/177#issuecomment-7324275310) |
| rust     | F2: push range `HEAD^1..HEAD`                                 | comment on [rust#272](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/272#issuecomment-7324275916)     |
| rust     | F8 class: a trusted-publishing fallback reported as a failure | [rust#283](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/283)                                        |
| rust     | F4 class: a stale `install-action` pin                        | [rust#284](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/284)                                        |
| rust     | F11 class: npm and pip lockfiles not audited on a schedule    | [rust#285](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/285)                                        |
| rust     | F1 class: pre-commit hooks never run in CI                    | [rust#286](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/286)                                        |
| cpp      | F6: TRAP cache on scheduled CodeQL                            | [cpp#49](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/49)                                            |
| cpp      | F2: diff-gated jobs on `main`                                 | [cpp#50](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/50)                                            |

Reused from the templates: the JS template's verified PR head range (extended
here to push events) and the Rust template's artifact download adapter idea
(skip-decompress plus a local extractor). F5 and F7 do not occur in the
templates: none reads an `||` engines range, and none downloads artifacts with
v8's extractor in a job that treats warnings as defects. The cpp template's red
scheduled Security (a missing `CONAN_AUDIT_PROVIDER_TOKEN_CONANCENTER` secret) is
a configuration gap for its maintainers, not one of these findings.
F14–F16 are in the solver, not in CI configuration; the templates do not run it.

## Upstream

- **command-stream pins `cross-spawn` exactly.** Comment with our reproduction,
  the `overrides` workaround and the fix (`"cross-spawn": "^7.1.2"`) on the open
  [command-stream#242](https://github.com/link-foundation/command-stream/issues/242#issuecomment-7324274030).
- **`actions/download-artifact` prints DEP0005.**
  [actions/download-artifact#484](https://github.com/actions/download-artifact/issues/484)
  already describes the cause (`unzip-stream`) and the `skip-decompress`
  workaround, so no duplicate was filed.

## Existing tools considered

- **`semver`** would parse F5's ranges, but the freshness gate runs before
  `npm ci` and has no dependencies; the subset it needs is about 60 lines and is
  tested against the ranges that occur in the lockfile.
- **npm `overrides`** is the standard way to lift an exact transitive pin until
  the dependency is fixed; no tool is needed.
- **codeql-action `trap-caching`** is the documented switch; no cache-key
  workaround is needed.
- **`actions/download-artifact` options** (`skip-decompress`, `digest-mismatch`)
  avoid the extractor; Python's `zipfile` is enough to extract safely, as in the
  Rust template's adapter.
