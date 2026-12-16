# Issue 3785 CI investigation continued

[Back to the first CI runs](issue-3785-investigation.md).

## Fresh native failures at 2347ebdf5 (2026-10-30)

Runs were created at 13:19:14 UTC for exact head
`2347ebdf5cb2148d27b89a51f69fb2bda4ce30a4`.
Native Qwen run 41062245341 passes, including all existing auth controls and
actual completed-history/private-disposal/resume positive and negative controls.
Downloaded workflow log: `ci-logs/native-qwen-41062245341.log` (439 lines).
Its history artifacts retain prior messages on shared runtime and specifically
reach native missing-session discovery after private runtime disposal. This
still does not implement a canonical current-provider auth adapter.

Codex job 124084688284 in run 41062245561 fails after reproducing the three
expected original identity cases. The job log was downloaded through the jobs
API while the other jobs were still running. In
`ci-logs/native-codex-intent-41062245561.log`, lines 272–283 install only the
minimal Rust profile; lines 339–350 show expected regressions followed by the
pinned rustfmt subprocess failing. Both compiler setup steps now explicitly
install the rustfmt component required by the identity applier. The full CLI
job was still running at inspection; no pending result is counted as success.

A separate actual CLI regression replaces ChatGPT credentials with explicit
API-key mode while retaining the previous OAuth token object. Token comparison
alone still permits stale identity publication. The strict actual CLI assertion
fails; the previous focused repair also fails this new case (11 pass, one fail).
Require the canonical resolved mode to remain ChatGPT as well as matching the
originating login. All twelve focused cases pass afterward. Nine actual
pre-repair controls reproduce four stale publications; rebuilt CLI positives
remain pending. Structural evidence is in
`evidence/native-identity-mode-controls.log`.

Claude run 41062245476 verifies the exact pinned binary digest, native storage
selection and all five healthy/writer controls, then fails in the owner-death
fixture. Workflow log `ci-logs/native-claude-41062245476.log`, lines 291–306,
locates the failed step; artifact `claude-owner-death.log`, lines 1–7, reports
`Synthetic request validation failed: ['SSLEOFError']` after two refresh requests.
The first response was intentionally held until its native owner was killed.
Handle TLS EOF/broken-pipe/reset only while sending that specific response after
the owner has been reaped; retain failures for peer/other requests and all other
TLS errors. Repeated actual owner-death controls pass after the fixture repair,
while the strict consumed-predecessor assertion still fails. This fixes fixture
accounting, not the unresolved native crash guarantee.

## Fresh native results at 69b1e8a46 (2026-10-30)

The runs created at 13:32:15–16 UTC use exact head
`69b1e8a464adcfef8c00223652924870de178ce0`. Claude run 41064060494 and
Qwen run 41064059810 pass. Claude retains the expected native owner-death
defect and a separately failing strict assertion; a green experiment does not
establish the crash guarantee. Codex run 41064060039's transaction job passes
all seven native transaction controls and all twelve focused identity cases.
Its full CLI integration job is still pending at this inspection.

The same Codex run's history job fails at 13:40:13 UTC. Preserved job log
`ci-logs/native-codex-history-41064060039.log:310–317` identifies the stock
request negative control. Its `native-history-request-before.log` artifact
reports ChatGPT replacement returning G0 where the fixture expected G1. The
exact stock 0.164.0 executable reproduces this locally. Native AuthManager
explicitly caches both auth modes until reload; selecting the local startup
catalog removes the unrelated request that previously caused a reload.

The stock negative control now requires stale G0 after replacement, logout
and recreation in both modes. The repaired path's requirements are unchanged:
G1 after replacement, no model request after logout or malformed/unsafe state,
and G2 after recreation, with two live clients per mode. Both exact-stock and
downloaded repaired-CLI controls pass locally, with zero external forwarding.
Structural results are retained in `evidence/native-stock-request-controls.log`.
Fresh native CI remains required for this fixture correction.

## Head 1c183b347 and compression follow-up (2026-10-30)

Native Codex run [41070646110](https://github.com/link-assistant/hive-mind/actions/runs/41070646110),
created at 14:18:01 UTC for `1c183b3475cf94dc99073820d46a1747cbf68947`,
passes all three jobs, including the corrected stock-history control and full
compiled CLI integration. Claude, Qwen, Workflows, Security and links also pass.

Checks/release run [41070646208](https://github.com/link-assistant/hive-mind/actions/runs/41070646208)
fails at dependency freshness. Downloaded `checks-release-41070646208.log`
lines 4116–4126 identify newly published Formal AI 0.355.24 and ESLint 10.14.0.
Commit `f649e1469` updates all four image pins, the bootstrap version, package
and lockfile, and the existing contract assertion. Local freshness and full
ESLint pass. Skipped downstream jobs are not counted as tested at this head.

The complete 732-file local default suite passes. Eight directory-preparation
regressions and 44 related tests pass again after the later helper; the six
pre-repair failures preserve their synthetic evidence.

A new actual-native compression lifecycle test reproduces a separate remaining
history defect. Canonical maintenance exclusion and active/archive compression
work with the intermediate adapter, but native SQLite stores a private config
alias; deleting both configs makes fresh resume fail while canonical compressed
history remains intact. The new exact-source SQLite path projection passes nine
standalone Rust controls; full compiled before/after verification is required
in the next run. Production canonical storage remains unfinished.

## Head 67da7a592: native success and packaged payload failure (2026-10-30)

Native Codex run [41076013002](https://github.com/link-assistant/hive-mind/actions/runs/41076013002),
created at 14:55:52 UTC for `67da7a5927f4ac2272a85557d845860a445be5d9`,
passes all three jobs. The compiled SQLite path adapter passes actual active
and archived compression, private-configuration disposal and fresh resume.
The selector-absent negative control still reproduces private metadata.

Checks/release run [41076013051](https://github.com/link-assistant/hive-mind/actions/runs/41076013051)
passes dependency freshness, lint, compilation and all test jobs. Packaged
Docker fails after its host-backed Codex mount check succeeds. Downloaded
`checks-release-41076013051.log` lines 67230–67243 locate the failure at the
first Agent/OpenCode installed-validator invocation. Its private child log
was removed with the disposable container, so CI does not expose the inner
exception at this head.

The exact generated validator payload reproduces `ERR_MODULE_NOT_FOUND` in
an empty working directory: the newly imported `storage-directory.lib.mjs`
is absent in the small Node task image. Carry that installed dependency as
a data-URL module with the validator, without requiring a package checkout
inside the task. The before test fails at the missing import; the after test
and five related gate/selection cases pass. Failed synthetic gate diagnostics
are now copied out before container removal and retained as a CI artifact.
Actual packaged host/nested confirmation remains required in the next run.

The local 733-file attempt stopped at file 506 because the Formal AI mount
fixture omitted the newly required migration-journal directory. Its 36 tests
pass after supplying that directory. A fresh 734-file default suite is running;
the subsequently added validator-payload regression is verified separately.

## Exact-head c7a6e20aa: workflow warning threshold

The checks run [41082125451](https://github.com/link-assistant/hive-mind/actions/runs/41082125451),
created 2026-10-30 15:35:31 UTC, fails its default suite at file 69/735.
Downloaded the completed job through the Actions jobs/logs API while the image
job was still running; its preserved local log is
`ci-logs/test-suites-41082125451.log`. Lines 1287–1306 identify
`tests/extracted-modules-2198.test.mjs:48`: `release.yml` has 1,354 lines,
above the 1,350-line early-warning guard. The separate shell line-limit job
passes because it fails only above 1,500; its passing exit was insufficient.

The exact regression fails locally before repair. Remove the duplicate inline
base-image reporting step: `scripts/docker-pr-build.sh` already reads both
Dockerfiles, refuses missing pins before building and prints both selected base
images. Keep that script invocation and the new diagnostic artifact upload.
The workflow is reduced to 1,344 lines without removing image validation.
Rerun the existing extraction guard, release-order and image workflow controls.
The full local suite started before the upload step was added and must be
reported with its actual selected 734 files; the newest payload test passes
separately. Fresh complete CI must cover all 735 selected files after repair.

Local verification after repair: the existing extraction warning guard and
release-order contract pass; all six release/image-selection controls pass.
The complete local 734-file default run has now finished successfully. The
new payload test (added after that run selected files) and updated packaged
gates pass separately. No local native CLI rebuild was attempted.

The next local run selects 736 files and stops at file 345:
`tests/test-docker-box-migration.mjs:67` still requires the removed duplicate
inline `sed` commands in release.yml. Preserved log
`/tmp/issue-3785-recovery/all-tests-global-prompts-current.log`, lines 8230–8249.
The actual build script still derives both base pins from the Dockerfiles;
update the migration regression to check that script and the workflow's call
together. The corrected migration test and extraction guard pass locally.
A new complete run is required; the stopped run is not reported as passing.

## Completed c7a6e20aa native and packaged jobs

[Native Codex 41082125240](https://github.com/link-assistant/hive-mind/actions/runs/41082125240)
passes all three jobs. The downloaded native-codex-auth-build artifact confirms
all ten journal safety tests, actual before/after symlink/hard-link controls,
interrupted migration and fresh resume after private-root disposal. Structural
output is retained in the case study's native-journal-safety-41082125240.txt.

The Docker job of [Checks/release 41082125451](https://github.com/link-assistant/hive-mind/actions/runs/41082125451)
also passes. Its downloaded job log `ci-logs/docker-pr-41082125451.log`
lines 3457–3464 confirm host and nested installed-package mount backing plus
Agent/OpenCode atomic replacement, deletion/recreation, two-task writes and
private-path refusal. Lines 3117 and 3335 confirm installed stock/runtime gates
in both image variants. The validator dependency fix is verified in actual Docker.
The overall workflow remains failed at the earlier default-suite line guard;
that outcome is not reported as a successful run.

## Completed 823fb80335 and subsequent dependency freshness failure

[Checks/release 41094570863](https://github.com/link-assistant/hive-mind/actions/runs/41094570863)
passes every job at 823fb80335. Downloaded full log
`ci-logs/checks-41094570863.log` records all 738 default files passing at line
63183 and both integration files passing at line 63245. Its Docker job
124198397248 passes the actual packaged host/nested backing and data checks.
[Native Codex 41094570272](https://github.com/link-assistant/hive-mind/actions/runs/41094570272)
also passes all three jobs. Its downloaded artifact verifies all eight staging
link refusals, both journal link refusals, plain/compressed/child interrupted
migration and fresh resume, and all eight constructor controls without forwarding
external tunnels. Structural evidence is retained in
`docs/case-studies/issue-3785/evidence/native-codex-staging-ci-41094570272.txt`.
All eight workflows at that commit pass. This does not complete the open issue
requirements or install the experimental native adapters in production.

The newer [Checks/release 41099170779](https://github.com/link-assistant/hive-mind/actions/runs/41099170779),
created 2026-10-30 17:28:47 UTC at 427f336085, fails before the downstream
test/image jobs. Downloaded `ci-logs/checks-41099170779.log`, lines 3819–3827,
reports eight stale Formal AI declarations: four Docker ARG values and four
corresponding cargo extraction results still select 0.355.24 after 0.355.25 was
released. Verify the authenticated upstream tag `v0.355.25` at
`f51bbf0a2862b3e8975aa0ae82691981b8a9e6a8`, then update the ARG in Dockerfile,
Dockerfile.dind, Dockerfile.formal-ai and coolify/Dockerfile. The existing five
freshness/image test files pass (21 tests). The authenticated full freshness
check reports zero stale and zero unresolved dependencies. A new packaged build
and downstream test run are still required; the early failure verified none of
them.

[Gemini 41099170547](https://github.com/link-assistant/hive-mind/actions/runs/41099170547)
and [Qwen 41099170515](https://github.com/link-assistant/hive-mind/actions/runs/41099170515)
pass on 427f336085. The downloaded Gemini log/artifact confirms all 13 native
writer controls at that commit. The additional local login/revocation controls
were added afterward and need their own CI verification.

## Expanded Gemini CI 41104225569: rotation control masked by callback assertion

[Run 41104225569](https://github.com/link-assistant/hive-mind/actions/runs/41104225569)
checks exact head `0b81c2ebd2d33c47a3c23df8f4b9c00f728c303e`, created
2026-10-30T18:08:01Z. Downloaded `ci-logs/native-gemini-41104225569.log`
lines 303–315 show the original-package rotated-refresh-token control failing
before the expected token-mismatch diagnostic. Its downloaded artifact
`gemini-rotation-before.log` instead reports `selected: rejected`, with one
completed exchange. The newly added callback assertion ran against the original
uncoordinated package and rejected its omitted callback before the parent could
check the older refresh-token loss. This did not reach the account stage.

The callback assertion now applies only to the inspected coordinated stage.
Repeating the exact original-package control again fails for the intended
`synthetic-refresh-G0` versus `synthetic-refresh-G1` mismatch, with one exchange.
The workflow still requires that failure and both generations; it has not been
weakened to accept arbitrary nonzero exits. The expanded positive stage and new
constructor/request stage still require fresh CI.

The preceding [Native Codex run 41099170608](https://github.com/link-assistant/hive-mind/actions/runs/41099170608)
completed successfully on `427f3360852c0216526e2b37e67bfd3122fb76ad` at
2026-10-30T18:05:09Z. Its three jobs pass, including rebuilt native request,
constructor, journal/staging and recovery controls. Its full log is preserved in
`ci-logs/native-codex-41099170608.log`.

## Checks 41104225711: bootstrap pin differs from the shipped image

[Run 41104225711](https://github.com/link-assistant/hive-mind/actions/runs/41104225711)
checks exact head `0b81c2ebd2d33c47a3c23df8f4b9c00f728c303e`, created
2026-10-30T18:08:01Z. Downloaded test-job log
`ci-logs/test-suites-41104225711.log`, lines 1242–1279, reports the existing
matrix test failing: `src/formal-ai-version.lib.mjs` still pins 0.355.24 while
Dockerfile and Dockerfile.formal-ai install 0.355.25. The prior Docker ARG update
missed the separate bootstrap constant. Minimum compatibility versions are
unrelated and remain unchanged.

The existing `tests/e2e-matrix-harness-3332.test.mjs` reproduces this exact
ambiguity locally before repair (eight passes, one failure). Aligning
`FORMAL_AI_BOOTSTRAP_VERSION` with the four image pins makes all nine matrix
tests pass. Together with the five existing freshness/image test files, all
30 reported tests pass. Authenticated upstream release metadata still reports
`v0.355.25`, published 2026-10-30T17:40:20Z. The complete default suite and
fresh exact-head CI are required separately; this focused pass does not
establish packaged image success.

The subsequent local full suite stops at file 553/738,
`tests/test-issue-2187-current-dependency-pins.mjs`: its separate expected Formal
AI version still says 0.355.24. The preserved local log
`default-bootstrap-aligned.log` reports that exact assertion. Updating the
expected release to 0.355.25 makes that existing test pass; a full
continue-on-failure run is in progress. This is a second missed declaration,
not evidence that the bootstrap repair failed.

The completed Checks run also passes its actual packaged Docker job. Full log
`ci-logs/checks-41104225711.log`, lines 17530–17535, confirms host and nested
daemon backing/data checks, Agent/OpenCode atomic replacement and
deletion/recreation, two task writes, and refusal of private redirection.
The workflow overall still fails on the test suite and requires a fresh run.

[Native Codex run 41104225493](https://github.com/link-assistant/hive-mind/actions/runs/41104225493)
passes all three jobs on the same `0b81c2ebd2d33c47a3c23df8f4b9c00f728c303e`
head. The full log is preserved as `ci-logs/native-codex-41104225493.log`.

## Checks 41111156810: expanded probe assertion needs formatting

[Run 41111156810](https://github.com/link-assistant/hive-mind/actions/runs/41111156810)
checks `37bcddb6ebed4bf9331ba425ea62739fec397691`, created
2026-10-30T18:56:40Z. Preserved `ci-logs/checks-41111156810.log`, lines
16840–16842, reports a Prettier warning for
`experiments/issue-3785/probe-gemini-native-writers.mjs` and exit 1.
Lines 32867–32868 identify lint as the failing job; downstream test-suite and
packaged Docker jobs were skipped. Adding another accepted manager hash made
the assertion exceed Prettier's single-line layout. The earlier changed-file
format check omitted this probe. A focused local check reproduces exit 1 before
formatting; the corrected assertion passes. Full `npm run format:check` and
`npm run lint` now pass locally, including all 40 shell/workflow retry guards.
A fresh Checks run is still required separately.

The complete local default suite now passes all 738 selected test files after
the bootstrap and expected-pin repairs. Its bounded command log is
`/tmp/issue-3785-recovery/default-all-aligned.log`; this local pass does not
establish that skipped packaged-image CI passed.

## Gemini 41111156696: full native CLI conversation stage passes

[Run 41111156696](https://github.com/link-assistant/hive-mind/actions/runs/41111156696)
passes on the same head, completed 2026-10-30T19:02:52Z. The full log is
preserved as `ci-logs/native-gemini-41111156696.log`; its downloaded diagnostics
artifact confirms the healthy TLS request, the original private-home history-loss
reproduction, canonical discovery/resume, four unsafe-history refusals and all
19 storage controls. The post-history 41 writer/account, 30 request and 11
canonical-read controls also pass. The three additional semantic controls and
parsed-record admission were added locally afterward and need fresh CI.


## Codex 41111156672 and Gemini 41116035148: compiled and retirement controls pass

[Codex run 41111156672](https://github.com/link-assistant/hive-mind/actions/runs/41111156672)
passes all three jobs on `37bcddb6ebed4bf9331ba425ea62739fec397691`. Its complete
log is preserved as `ci-logs/native-codex-41111156672.log`. Downloaded diagnostics
confirm canonical compression and fresh resume, unsafe migration-stage refusals,
two live model clients observing replacement/logout/recreation, alternate native
constructor refusal and all 12 upstream prompt-history tests. These are source
experiments; production integration and complete lifecycle remain unfinished.

[Gemini run 41116035148](https://github.com/link-assistant/hive-mind/actions/runs/41116035148)
passes on `4a6be5dfb30e1ae122a183ef744400f6af41cab2`, created
2026-10-30T19:32:09Z. Its complete log is preserved as
`ci-logs/native-gemini-41116035148.log`. Downloaded diagnostics verify all seven
unsafe active-record controls, five actual native retirement controls, 29
storage controls and the authentication regressions. Live-peer control JSON
confirms successful retention, explicit busy-deletion refusal and preserved
record prefixes/inodes. This verifies the semantic admission and retirement
commits after the previous formatting-only CI failure. The subsequent local
archive discovery/resume and publication-race controls need fresh Node 24 CI.

## Gemini 41146984829: preserve coverage within bounded jobs

[Run 41146984829](https://github.com/link-assistant/hive-mind/actions/runs/41146984829)
was created at 2026-10-30T23:52:13Z for
`3aff67264dc719995d90c9a02a7189178d7cfa11`. The new native tracker job passes,
including all 32 scenarios, complete CLI tools and seven startup refusals. The
credential/history job is cancelled after 15 minutes; check 124374272496's
annotation explicitly says “The job has exceeded the maximum execution time of
15m0s”. Its 1435-line log is retained as
`ci-logs/native-gemini-41146984829.log`. Lines 1409–1418 show the final native
authentication regression step starting at 00:05:47Z and cancellation at
00:07:23Z, without an assertion failure in the workflow log.

Compared with the passing run 41143418875, multiple independent finite controls
are slower: writer/login/revocation checks take 68.7 rather than 43.0 seconds;
unsafe artifact controls 53.1 rather than 36.4; unsafe archive controls 58.4
rather than 36.3. The final authentication step previously completed in 64.1
seconds. These timings identify accumulated suite duration as the job-level
problem; they do not establish that the interrupted assertions passed.

Move the final 13 history/discovery/retirement/import/authentication checks into
an independent job that reconstructs the same pinned shell-history package.
Every one of the existing 73 named checks remains exactly once, and each job
keeps its 15-minute bound. The new job uploads its own diagnostics. Fresh CI
must verify the interrupted controls and this partition; the earlier tracker
success alone does not make the Gemini workflow pass.


## Tracker head 3aff67264d: compiled native and complete pipeline checks

Checks/release run 41146984792 and native Codex run 41146984988 both pass at
`3aff67264dc719995d90c9a02a7189178d7cfa11`, created
2026-10-30T23:52:13Z. Preserve the complete 72,149-line Checks log and 1,786-line
Codex log locally, with exact-head job metadata. Checks full-log line 71624
confirms all 739 default files; line 71686 confirms both integration files.
Lines 44492–44497 verify actual packaged host/nested backing and Agent/OpenCode
atomic replacement, deletion/recreation and two-task directory writes.
Codex passes all three compiled
jobs. Gemini's native tracker job 124374272320 passes and its complete set of
324 artifact files is preserved, including forty actual native process results,
complete CLI task lifetime/seven refusal controls and fresh-source reconstruction.
The Gemini sibling credential job is canceled at its 15-minute total as detailed
above; the independent job partition still needs a fresh run. These results do
not establish production canonical authentication or the remaining A1–A12 scope.

- https://github.com/link-assistant/hive-mind/actions/runs/41146984792
- https://github.com/link-assistant/hive-mind/actions/runs/41146984988
- https://github.com/link-assistant/hive-mind/actions/runs/41146984829


2026-10-31, complete ACP baseline b44086a4cd2d:
- All eight runs created 01:44:34Z have success at that exact SHA. The final
  compiled Codex job ends 02:18:54Z; later local work was held for that result.
- Checks 41156793281: all 739 default files at log line 63290, both integration
  files at 63352, nested restart controls 71715-71720, installed-package backing
  and two-task/atomic replacement controls 71722-71727, all Docker pass 71729.
- Codex 41156793261: full 1791-line log preserved. Exact storage/index tests
  pass at 344/365, actual status/logout at 701; owner-death strict before at
  758, repaired actual CLI controls 843-852. Downloaded native-codex-auth-build
  artifacts confirm owner-death refusal, explicit repair, native TUI/prompt
  history, both actual API-key/ChatGPT peers and constructor refusal controls.
- Gemini 41156793225: all six jobs pass; complete 3530-line log and all 123 ACP
  artifacts retained. Strict before failures 408/434/460/486, fresh eighteen
  stages 531-538, metadata 54 and auth 41/30/11 assertions all pass.
- Workflows 41156793178, Links 41156793063, Qwen 41156793264, Claude 41156793128,
  Security 41156793433 also pass. Claude still reproduces its upstream defect.
- These results precede terminal reopen/admission, headless and child repairs.
  Fresh exact-head CI remains required; baseline green is not their evidence.
- Latest issue/PR conversations, inline comments and reviews refreshed and
  unchanged. Default branch remains 279ac05609d2, already an ancestor of HEAD.

2026-10-31, checked child-history stage:
- Healthy private actual root/generalist delegation edits, completes and returns
  to root inference before the strict canonical before control fails. Native
  recursive mkdir creates 0755 child parents; checked 0700 allocation repairs it.
- Fresh twenty-two-stage reconstruction retains seventeen identical native files.
  Actual root/child recording, private-home disposal, discovery and resume pass;
  unsafe mode, symlink and parent replacement refuse before child execution.
- Fresh-package shell 28, metadata 54, auth 41/30/11, terminal 4, ACP 3, both
  headless engines 4 each, owner refusal/recovery 5 and live/startup refusal 1/2
  all pass locally. Exact new-head CI and broader lifecycle work remain open.

2026-10-31, terminal/headless/child baseline 533cc3a20c01:
- All six Gemini jobs pass in 41160834587, created 02:37:16Z at the exact SHA.
  The final ACP job completes 02:46:54Z. Full 3681-line log is preserved.
- Nine strict before failures reproduce ACP, terminal, both headless engines
  and child-recording defects. Fresh twenty-two-stage reconstruction produces
  seventeen identical native files without applicability-check mutation.
- All 272 ACP artifacts are downloaded and inspected: 45 control logs, nine
  expected failures, no unexpected failures; 43 network logs have no errors.
  Full metadata 54, shell 28 and authentication 41/30/11 assertions pass.
- Artifact 13027595764 has SHA-256
  2add9af1456612e74b1ba41404e200433b12572236ee31227684fce4a02cedf6.
- Added interruption controls and conversation-evidence repair follow this
  pushed baseline and still require their own exact-head CI. Codex and main
  checks are still running while this Gemini evidence is recorded.

2026-10-31, retained complete native conversation evidence:
- Before repair, helper append/read rollback and identical-byte inode
  replacement all fail their strict refusal assertions after healthy native
  writes. Actual CLI also completes inference after losing its recorded real
  write_file call/result to an older valid conversation generation.
- Stage 23 retains process-local inode and complete byte-prefix evidence.
  Actual CLI now refuses without another model request, preserving its healthy
  project edit and protected complete audit plus substituted bytes and inode.
- Full storage 69 and fresh twenty-three-stage/seventeen-file reconstruction
  pass. A real discovery peer appends its native summary beside a live terminal;
  the terminal's next inference retains original model history and full audit.
- Fresh surrounding metadata 54, shell 28, authentication 41/30/11, child
  refusal/private behavior, terminal live/startup refusal 1/2, owner recovery 5
  and delayed/interrupted admission 2/3 all pass. Local static checks pass.
- This stage and the admission interruption controls follow 533cc3a20c01 and
  still need fresh exact-head CI. Persisted fresh-process rollback detection,
  power loss, remaining writers and production integration remain unfinished.

All eight workflows pass at exact pushed head `533cc3a20c01814c7ae6f297eebdc09f7f478be6`;
created 2026-10-31T02:37:16Z, final Codex completion 03:10:52Z. Full Checks
log has 72,226 lines: default files pass at 63,344, integration at 63,406,
installed host/nested Docker controls at 66,875–66,880 and completion at 66,882.
Compiled Codex log has 1,791 lines; all three jobs pass. Downloaded and inspected
all 94 native build diagnostic files in chunks of at most 1,500 lines. Native
owner-death refusal, explicit repair, two-live-client authority changes,
interrupted migration, history resume and unsafe staging controls pass.
See `docs/case-studies/issue-3785/evidence/ci-533cc3a20.txt` and its companion
Gemini evidence. These successful runs precede the unpublished evidence and
streaming repairs; they establish no production/all-six completion claim.

2026-10-31, actual terminal/ACP streaming after audit rollback:
- Stage 23 correctly rejects recording but delivers the final answer before
  that rejection. Both strict native protocol controls reproduce it after a
  healthy real edit and complete recorded tool result.
- Stage 24 admits native dispatch and every response chunk against retained
  evidence, and always settles dispatch serialization after cleanup refusal.
  Both actual clients refuse answer delivery and a subsequent prompt, retaining
  the healthy edit and protected/substituted audit bytes and inode identities.
- Fresh reconstruction checks twenty-four stages and seventeen identical files.
  Actual terminal, ACP, both headless engines, legitimate discovery peers,
  root/child recording and all restore cycles pass. Surrounding metadata 54,
  shell 28, authentication 41/30/11 and admission interruption 2/3 pass locally.
- All subprocesses finish; Python parsing, formatting, workflow/ShellCheck,
  secrets, file-size and whitespace checks pass. Fresh exact-head CI is still
  required. Persisted rollback authority and production lifecycle remain open.

2026-10-31, e375e9df5070 CI storage-stage mismatch:
- Runs are created 03:24:35/36Z after the 03:24:22Z commit and match its full SHA.
  Gemini run 41164253228 fails four independent jobs: history, tracker, Git and
  restorable tools. Their earlier helper stages intentionally precede stage 23.
- Downloaded complete job logs: history 124428265020 line 337, tracker
  124428264987 line 476, Git 124428265068 line 497 and restore 124428265087
  line 488 report exit 1. Downloaded all four diagnostic artifacts. Each storage
  control passes 61 earlier scenarios before the new evidence-rollback case;
  its worker diagnostic line 5 reports Missing expected exception for retained
  conversation evidence. History control lines 63-69 show the parent assertion.
- Reproduced the same strict failure locally on the shell-history package before
  changing suite selection. The shared suite had acquired stage-23-only tests
  unconditionally; the independent jobs still build their intentional stages.
- Add --conversation-evidence, requiring the exact repaired helper, to the
  final-stage full suite. Earlier suites retain all 65 original assertions;
  explicit evidence scenarios still run and fail as strict before controls.
- Local complete suites pass 65/65/69 on the base, child and retained-evidence
  helpers respectively. Native source is unchanged by this CI repair. New
  exact-head CI remains required; broad production criteria remain unfinished.

2026-10-31, e375e9df5070 completed Gemini source-stage evidence:
- The ACP/restore and credential-read jobs pass; the overall workflow fails the
  four earlier-stage suite-selection mismatches documented above. Preserve its
  full 3,674-line log and review it in chunks of at most 1,500 lines.
- Download all 418 ACP artifact files. Its 66 control logs contain 17 expected
  strict before failures and no unexpected assertions; all 60 network logs have
  no errors. Fresh reconstruction verifies twenty-four checked stages and all
  seventeen identical native files. Streaming refusal, complete evidence,
  legitimate peer metadata, delayed/interrupted admission and surrounding
  metadata/shell/authentication checks pass at the exact pushed SHA.
- Artifact 13028532375 has SHA-256
  1453b0b521c5ac5d51892c1cb159520f47fafa4fbaa3c39b88b3e179cd0c7826.
  See docs/case-studies/issue-3785/evidence/ci-e375e9df5-gemini.txt.
- Suite selection and child restore coverage are pushed at e51270e05e88.
  All eight new workflows are created 03:38:35Z at that exact SHA; their results
  remain pending. Complete production/lifecycle acceptance remains unfinished.


2026-10-31, e51270e05e88 completed Gemini correction and child restore:
- Gemini run 41165252934 matches the pushed SHA and starts 03:38:35Z. All six
  jobs pass, including the four earlier-stage suites that failed at e375.
- Preserve the full 3,806-line workflow log; inspect it in three chunks of at
  most 1,500 lines. No error annotations. Download all 445 ACP artifact files:
  72 controls contain 17 expected strict before failures, no unexpected
  tracebacks, and all 66 network logs have no errors.
- Both complete child-edit restore cycles pass five assertions and seven actual
  model requests. Fresh twenty-four-stage reconstruction and surrounding
  metadata/shell/authentication checks pass. Artifact 13029412025 has digest
  e5a3041cb82dd92dd7f25b506590d582949842c4dad0f028f3883a135c0da7af.
- Push concurrent-child coverage at 8f9ca8867a; its eight new workflows start
  03:52:22Z. The preceding Codex run is canceled by that push. Complete current
  exact-head CI and broad production/lifecycle acceptance remain unfinished.

2026-10-31, 8f9ca8867a concurrent-child CI evidence:
- Gemini run 41166203183 matches the pushed SHA, starts 03:52:22Z and finishes
  04:04:23Z. All six jobs pass. Preserve the complete 3,815-line workflow log
  and all 461 ACP artifact files. The 76 control logs contain 17 expected strict
  before failures and no unexpected tracebacks; all 70 network logs have no
  errors. Both concurrent selected engines pass 3 assertions/8 requests and
  both unselected controls pass 2/6. Metadata/shell/authentication remain passing.
- Artifact 13028334343 has digest
  e267539188e4f36d8bb7d5f3d613ab1cb16d4513edc5913e876cdb1b365f27ef.
  See docs/case-studies/issue-3785/evidence/ci-8f9ca8867-gemini.txt.
- Preceding Codex run 41165252987 is canceled by the 8f9 push, not a native test
  assertion: its preserved log line 1008 reports The operation was canceled
  during the full supported CLI build. Current exact-head CI remains required.

2026-10-31, actual acknowledged native plan retention:
- Reproduce whole-private-home disposal deleting a complete acknowledged plan
  with selected canonical history before applying stage 25. The final fixture
  repeats the exact strict failure after two actual provider requests.
- Redirect native Storage plan paths and actual standard filesystem admission,
  retain complete journal generations, and register the native Plan Mode rule
  for the current canonical directory without overriding higher-priority denial.
- A separate strict reserved-name experiment demonstrates that accepting
  .publish-synthetic.md collides with publication metadata. Reject reserved
  metadata prefixes in both plan validation and the publication allowlist.
  The final storage suite passes 29 assertions across 23 bounded scenarios.
- The first real replace fixture omitted the native required instruction field;
  the actual tool rejects its schema before modifying the plan. Correct the
  synthetic tool arguments and rerun rather than relaxing native validation.
- Final real selected/fresh controls pass 3 assertions/5 requests each, private
  passes 2/2 and four unsafe controls pass 2/3 each, all without network errors.
  Reconstruct all 25 stages and require 17 identical files. Final surrounding
  history 69, metadata 54, shell 28, both concurrent engines 3/8, child restore
  5/7 and ACP/third-terminal restore 3/5 pass. Static checks pass; CI is pending.
