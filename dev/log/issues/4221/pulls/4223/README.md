# Development log: issue 4221 / PR 4223

Issue: <https://github.com/link-assistant/hive-mind/issues/4221>
Pull request: <https://github.com/link-assistant/hive-mind/pull/4223>
Analysis: [`docs/case-studies/issue-4221/README.md`](../../../../../../docs/case-studies/issue-4221/README.md)

`*.log` is ignored by git, so logs are committed gzipped (`zcat <file>.log.gz`).

## Runs on `main` (5b5d2481e, 1f9b785da, 2f080d060)

| Run         | Workflow                  | Result  | Evidence                                                                                                                                                                                         |
| ----------- | ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 46252942610 | Checks and release        | failure | `ci-logs/run-46252942610.json`: `lint` and `validate-docs` fail after a web edit of `README.md` (F1)                                                                                              |
| 46253027507 | Checks and release        | failure | `ci-logs/run-46253027507-failed.log.gz` line 8372: `README changed only README.md; also update README.zh.md, …`; line 8749: `Failing jobs: lint, validate-docs` (F1)                             |
| 46260380569 | Checks and release        | failure | `ci-logs/run-46260380569-lint.log.gz` line 4142: Prettier `[warn] README.md` (F1)                                                                                                                |
|             |                           |         | `ci-logs/run-46260380569-validate-docs.log.gz` line 4219: `🎉 Documentation language sync checks passed!` although README is still out of sync (F2)                                             |
|             |                           |         | `ci-logs/run-46260380569-detect-changes.log.gz` line 4104: `Comparing HEAD^ to HEAD` (F2); line 4101: `Dependency freshness: 8 stale` (F4)                                                      |
|             |                           |         | `ci-logs/run-46260380569-native-codex-assemble.log.gz` line 277, `…-installed-linux-x64.log.gz`: `[DEP0005] DeprecationWarning: Buffer() is deprecated` from `actions/download-artifact@v8` (F7) |
| 46301762870 | Formal AI Draft           | failure | `ci-logs/formal-ai-draft-46301762870.log.gz` line 8081: `❌ gh-upload-log failed (log, attempt 1/3)`, then the fallback succeeds (F8); the job ends `Finished without changes` (exit 5, by design) |
| 46366281694 | Formal AI Draft           | failure | `ci-logs/run-46366281694-failed.log.gz`: the same `❌ … attempt 1/3` and the same by-design exit 5                                                                                                |
| 46440068684 | Cleanup Test Repositories | success | `ci-logs/cleanup-46440068684.log.gz` line 318: `1384 fixture branch(es) retained by a repository rule` (F10); `ruleset-21204104.json`                                                             |
| 46489682104 | Security (schedule)       | success | `ci-logs/security-46489682104-codeql-js.log.gz` line 5753: `Failed to save: Unable to reserve cache with key codeql-trap-1-2.27.6-javascript-2f080d06…` (F6)                                     |
|             |                           |         | `ci-logs/security-46489682104-npm-audit.log.gz`: audits only the root lockfile (F11); GHSA-ghv9-86vm-4v8m was published the next day (F3)                                                        |
| 46584560342 | Dependabot Health         | failure | `ci-logs/dependabot-health-46584560342.log.gz`: `#4105 7 unfinished "Dependabot is rebasing this PR" banners` (F9); `pr-4105.json`: open, `CONFLICTING`                                          |
| 42657181071 | Graph Update: pip         | success | `ci-logs/graph-update-pip-42657181071.log.gz` lines 117–121: `"status": "skipped", "reason": "missing manifest files"` for `docs/case-studies/issue-3863/raw` (by design, after c81723999); line 68: `rehash: warning` from Dependabot's updater image |
| 46709335426 | Formal AI Draft (#4219)   | failure | `ci-logs/formal-ai-draft-46709335426.log.gz` line 955: `⚠️  Warning: Could not determine token scopes from auth status` under an installation token (F17); the job ends with the by-design exit 5 |
| 46717115654 | Formal AI Draft (#4221)   | failure | `ci-logs/formal-ai-draft-46717115654.log.gz` lines 1150–1153: `No pending invitation found` after both listings failed (F16); 1155, 1158, 4580, 4587–4605, 4683: raw probe JSON (F15); 957: token scopes warning (F17); 4620–4669: gh-upload-log under an installation token (F14); the draft job ends with the by-design exit 5, and `report-checks` waits up to 200 minutes for the dispatched checks |

## Runs on this pull request

| Run         | Workflow  | Result  | Evidence                                                                                                                           |
| ----------- | --------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 46734275868 | Workflows | failure | `ci-logs/workflows-46734275868-zizmor.log.gz` lines 300–303: `self-repository` on the new download-artifact call sites, exit 12 (F13) |
| 46745941209 | Checks and release | failure | `ci-logs/run-46745941209-failed.log.gz` line 38: `Dependency freshness failed: 12 stale, 0 unresolved` once Sentry 11.22.0 is published (F4 recurrence) |
| 46751943198 | Checks and release | failure | `ci-logs/test-suites-143026621242.log.gz`: `Failed test files:` `installation-token-access-2324`, `lint-enforcement-3278` (`src/github.lib.mjs has 1 finding(s), its baseline says 3`, F19) and `sub-session-size-diagnostics` (F18 follow-up) |

`main-runs.json` lists every `main` run from 2026-11-28 14:19 to 2026-12-01 18:38 UTC.
`check-runs-2f080d060.tsv` lists the check runs of the head commit and `annotations.tsv` their annotations.
Each `ci-logs/run-*.json` holds the run's jobs and their conclusions.

## Reports

`template-issues/{js,python,rust,cpp}.md` are the template audits; `filed-reports/` holds the
bodies that were filed, and `filed-reports/urls.txt` maps each body to its URL.

- js: [#330](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/330) (cross-spawn and minimatch advisories),
  [#331](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/331) (TRAP cache),
  comment on [#326](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/326#issuecomment-7324274669) (push range).
- python: [#181](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/181) (TRAP cache),
  [#182](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/182) (pre-commit not run in CI),
  comment on [#177](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/177#issuecomment-7324275310) (push range).
- rust: [#283](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/283),
  [#284](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/284),
  [#285](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/285),
  [#286](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/286),
  comment on [#272](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/272#issuecomment-7324275916) (push range).
- cpp: [#49](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/49) (TRAP cache),
  [#50](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/50) (push range).
- Upstream: comment on [command-stream#242](https://github.com/link-foundation/command-stream/issues/242#issuecomment-7324274030) (exact `cross-spawn` pin).
  [actions/download-artifact#484](https://github.com/actions/download-artifact/issues/484) already describes DEP0005 and the same workaround, so no new report was filed.
