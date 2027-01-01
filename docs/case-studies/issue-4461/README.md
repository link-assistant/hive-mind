# Reviewing failure handling

Run `node scripts/failure-inventory.mjs --detail > /tmp/hive-paths.jsonl` on the candidate. Each line identifies a path, line number, category and fingerprint. Compare it to the previous revision and inspect the enclosing function or job. Include callback, cleanup, cancellation, persistence and user-visible outcomes in the review. The inventory deliberately omits command text and literals from the report.

The original failure-inventory.json records candidates for investigation. A match means the scanner found the same signals. It says nothing about correctness, runtime reachability or ownership. JavaScript control flow and package lock entries have structural checks. Text patterns in other languages can miss indirect calls or match comments.

For a new or changed finding, run `node scripts/failure-inventory.mjs --snapshot` to find its file digest. Add a decision in decisions.json using the digest before the first space, a reason explaining the behavior on failure, and the path of the regression test. If a file loses its last tracked signal, review its remaining entry point and update its digest. A markerless file still appears as `entry` in the detail output. References under tests must include a test declaration with a callback. The scanner rejects common static skips and empty files. Only test results establish that the relevant scenario ran. Leave the original inventory intact. Run the referenced tests and `node scripts/failure-inventory.mjs`.

For upstream workarounds, link the issue, identify the affected versions or environment, and specify a testable condition for removal. Verify the pinned version and the actual call site before retiring a workaround. Use localPolicy only for a genuine local decision or a false positive. The launcher investigation includes [start issue 313](https://github.com/link-foundation/start/issues/313). The [verification ledger](../../../dev/log/issues/4461/pulls/4462/verification.md) tracks unresolved evidence separately.

### CI scripts outside the application

Review `scripts/lib/ci-probes.mjs` when adding an executable CI input under `experiments/`. The detector and failure inventory share this list. Include fixture helpers, package manifests and the expected schema as well as the entry point. The inventory test checks literal paths in workflows, actions and scripts against tracked files. Generated paths inside temporary containers and dynamically constructed names require a separate check of their producer. A disposable Git repository tests each selection in isolation so a concurrent source edit cannot hide a missed workflow.

## Native schema decision

Run `experiments/issue-4461/stock-schema.mjs` with the pinned current executable, its version and the previous executable, in that order. The synthetic Responses provider runs on loopback, requires no credentials and waits for SQLite initialization during the first response. The post-exit checks require complete inventories. Each child has a 512 MiB data limit, 8 MiB stack and no core dump. A smaller allocation limit interrupted native startup before all stores were initialized in local trials.

The 0.164.0 fixture has six stores. Upgrading through the stock CLI to 0.180.0 adds the turn metadata store. The state database changes threads, adds session model IDs and four indexes. History changes two tables and adds three indexes. Only the upstream application performs those migrations. A resumed upgraded host must match the fresh profile exactly. An old task with incompatible history must retain its original fork for later reconciliation. Do not copy its rows into the migrated host by position. The workflow records both inventories and changed object names without row content. Compare both profiles, update fixtures and exercise resume before approving a future version.

When a host appends plain nullable columns to an ordinary table, the worker can align disposable snapshots with NULL placeholders. The worker excludes these columns from updates and requires the full old row to match before deleting it. The writer and the next resume baseline keep the original schema. A column dropped by the task, a new default, a version mismatch, changed migration records or an affected ordered projection still require compatible upstream schemas. Trigger-bearing stores also retain their forks in this case. See the retained-writer cases in tests/issue-4461-storage.test.mjs.

## npm installation review

The release check inspects each tracked npm lock, including optional and nested entries. It accepts registry archives with SHA-512 integrity and the native alias used by both Codex profiles and a reviewed codec alias. A changed install hook package, alias or non-registry source requires review. The package archive verifier separately compares installed files against the cached archive before running the CLI fixtures.

The exceptions in installation-review.json refer to exact content. Review the source and update the evidence when a package changes.

- [Agent Commander 0.27.0](https://github.com/link-assistant/agent-commander/releases/tag/js_0.27.0) dropped the GitHub conversation archive. The registry distribution requests conversation-lino-codec as an alias for lino-objects-codec 0.7.0 alongside the newer codec. The alias requires the exact package name, version, registry address and archive integrity. The codec has a Husky prepare command and no install hook. The December 30 sample covers 356 repositories after removing conversation. The release also adds process and usage evidence. The option and adapter tests exercise supported tools, session metadata, prompt policies and usage handling.
- The CPU profiler checks or builds its native binding. node-pty 1.1.0 uses a prebuilt terminal module or node-gyp and runs a post-install helper.
- The stock Gemini lock contains keytar and node-pty 1.0.0. The Qwen lock contains audio-capture. These are native bindings. Both fixture installs omit optional packages and disable lifecycle scripts.

Run the upstream-agents test and the scanner before accepting a dependency change. A registry download with npm pack and a package spec retrieves an existing release. Packing the installed directory would create a new archive. The source scan checks tracked paths and common modification commands. It cannot prove arbitrary runtime-generated commands safe or attest the contents of a live mounted image.

## Command ownership

The lock selects command-stream 4.1.1. The following tests exercise that installation on Linux.

- [Interrupted output](https://github.com/link-foundation/command-stream/issues/279) disappeared on 4.1.0. The timeout in issue-4461-commands now retains both diagnostic streams and rejects the partial output for Git decisions.
- [Inherited terminal input](https://github.com/link-foundation/command-stream/issues/272) affected 4.0.2. The PTY and pipe controls in probes-4446 pass for direct calls and the noninteractive probe. Keep background stdin disabled because those probes have no interactive user.
- [Abort listeners](https://github.com/link-foundation/command-stream/issues/274) accumulated on 4.0.2. The shared-signal control in issue-4461-commands observes zero listeners after normal and cancelled runs. Direct arguments preserve spaces, quotes, empty strings and shell characters. Hive still needs a detached child and independent shutdown forwarding. Literal arguments alone do not verify those responsibilities.
- [Worker cleanup](https://github.com/link-foundation/command-stream/issues/275) was unavailable on 4.0.2. OpenCode opts into cleanupWorkers for its short-lived command and probes. The regression uses a worker that clears the task marker and exits on its own after three seconds if cleanup fails. Keep marker-based cleanup for separate groups until ownership can be established across that boundary.
- [Capture failures](https://github.com/link-foundation/command-stream/issues/276) could fabricate exit 1 on 4.0.3. The installed decoder now rejects the iterator with separate child evidence. Streaming task adapters disable unused capture. Connection checks enforce a one MiB limit. Keep the combined iterator and completion tests when changing the runner.

[Agent Commander 0.28.0](https://github.com/link-assistant/agent-commander/releases/tag/js_0.28.0) checks the Node version on CLI startup, reports unknown options and adds process inspection and signaling. [Agent Commander 0.29.0](https://github.com/link-assistant/agent-commander/releases/tag/js_0.29.0) separates native session records from live process observations and distinguishes socket endpoints. The installed start-agent --version returned 0.29.0. Keep independent checks of process identity and activity even after [the upstream audit](https://github.com/link-assistant/agent-commander/issues/156) covered process evidence, recorded sessions and socket semantics across agents and platforms and the same fixtures pass on the installed release.

The agent-commander 0.27.0, 0.28.0 and 0.29.0 monitors passed the four synthetic process tests in experiments/issue-4461/commander-monitor.py. These tests run separately from the launcher. The fixture checks [service roles](https://github.com/link-assistant/agent-commander/issues/109), [PID and start mismatches](https://github.com/link-assistant/agent-commander/issues/112), [argument parsing](https://github.com/link-assistant/agent-commander/issues/113), [launcher evidence](https://github.com/link-assistant/agent-commander/issues/114) and [idle protection](https://github.com/link-assistant/agent-commander/issues/115) reported against 0.24.0. Hive does not call monitor-agent to authorize process termination. A session argument or old transcript alone cannot establish activity.

## Checking development log publication

A successful Git hook can still change the staged files. The publisher records the blob IDs of the sanitized copies and checks the commit contents and changed paths before pushing that revision. A mismatch or interruption can leave a directory named `hive-mind-publication-check` in the Git directory. Subsequent development log publications stop until the commit is reviewed.

First check for an active publisher. Inspect the local history, staged changes and the evidence in private. If a commit contains unexpected bytes, prevent any push of that commit or its descendants and preserve the workspace. After verifying that the history is safe to publish and no publisher is running, remove only the empty verification directory. The separate `hive-mind-pending-evidence` marker still requires confirmed retrieval of the retained objects.

### Reviewing dependencies

From the repository root after `npm ci --ignore-scripts`, run the following with an authenticated GitHub CLI. Check exit status before replacing any baseline.

```sh
node experiments/issue-4461/dependency-sources.mjs > /tmp/owners.json &&
  mv /tmp/owners.json docs/case-studies/issue-4461/dependency-sources.json
node experiments/issue-4461/upstream-signals.mjs --live > /tmp/upstream-report.json
```

Inspect source changes and the CI artifact `upstream-report`. The first field for each dependency is the GitHub repository or GitLab project, followed by the sorted versions. Check for transfers or different owners across versions since the lookup uses one manifest per package. The initial inventory contains 512 names across the tracked npm locks and dependency freshness checks. One source remains unknown. Neither the installed nor the published manifest for `@dotenvx/providers` 0.3.13 identifies its repository. The published commit was absent from the public dotenvx repository. Keep this provider gap open until the publisher confirms the source and the supported credential backends can be checked.

For [libphonenumber-js](https://gitlab.com/catamphetamine/libphonenumber-js), use public GitLab releases or the latest three tags when there are no releases. Rank at most 500 open issues by upvotes and show missing evidence if pagination fails or exceeds that bound. The December 31 sample had 73 open issues and tags v1.13.17 through v1.13.19. Issues 157 and 166 concern metadata and validity, 39 concerns area codes, 132 concerns CommonJS and TypeScript and 58 concerns E.164 extraction. The installed 1.13.19 updates metadata to 9.0.46. The sanitizer imports the parser for phone number generation in `fake.js`. Hive Mind selects `hive-mask`, so the relevant exposure is loading the package. Run `tests/issue-4461-sanitizer.test.mjs` and reassess before enabling fake generation.

For each changed repository, review the indicated release tags and issue numbers against the callers, imports, failure modes and supported versions. Record a regression test or explain why the change cannot affect this project. Treat unavailable and empty responses as gaps. In the first sample, 27 of 357 repositories had neither releases nor open issues in the response. Sampling up to three recent releases and five most reacted-to open issues can miss relevant changes. The report stores fingerprints of notes and issue content to detect edits without copying upstream text. Version drift fails the check. Upstream changes are reported for review and do not by themselves indicate incompatible behavior.

After review, refresh the sample with `node experiments/issue-4461/upstream-signals.mjs --live --snapshot`, check for missing sources, and save the JSON to `docs/case-studies/issue-4461/upstream-signals.json`. Format both JSON files with Prettier before committing.

### First comparison on 97cde42df

[CI report](https://github.com/link-assistant/hive-mind/actions/runs/52667623559/job/162991360609) returned all 357 repositories. No release fingerprints changed. Twelve of 26 differences were permutations of the same issues. Comparing by issue number left 14 repositories and 23 incoming issues. Membership changes can reflect ties near the sampling boundary. These are the initial applicability decisions for the incoming records.

- docker/setup-buildx-action#663 and link-foundation/link-cli#245 concern upstream dependency dashboards. Neither reports a changed Docker build input or a failing Link CLI invocation. The image verification and bot-state checks exercise the installed tools.
- dotenvx/dotenvx#1016 and #1005 concern rewriting values during decryption. The bot invokes config with existing environment precedence. It does not run the decrypt command against operator files. This check does not establish encrypted-file round trips.
- eslint/rewrite#547 concerns plugin renaming in an extended configuration. The repository loads the blocking rule directly. The lint job runs independent positive and negative fixtures.
- getsentry/sentry-conventions#318, #803 and #659 concern mobile measurements, product attributes and span definitions. getsentry/toolkit#411 requests new JSON output. Hive Mind does not derive worker completion from any of those fields.
- jridgewell/sourcemaps#67 concerns null original source names. The task classifier uses structured events and exit evidence. It does not use mapped source positions as execution identity.
- link-assistant/formal-ai#1706, #453, #557 and #483 request changes to command interpretation, planning, interface controls or fallback models. No adapter contract changed. [Formal AI #1713](https://github.com/link-assistant/formal-ai/issues/1713) reports an applied edit despite a failed obligation on 0.359.9. Treat partial edits as possible on failure. The 0.359.13 pin alone cannot establish recovery. Check the draft failure and preservation cases before changing automatic retries.
- link-assistant/router#774, #764 and #732 request provider compatibility, marketplace and transport features. Existing configuration does not require these optional transports. Connection admission and post-spawn monitoring have separate router fixtures.
- squirrelchat/smol-toml#12 requests a key parser. Our usage relies on parse and stringify. tj/commander.js#2718 concerns near-match suggestions. Command routing does not consume suggestion text. visionmedia/bytes.js#69 concerns decimal formatting. Resource admission uses numeric bytes. whitequark/ipaddr.js#185 requests subnet containment. No access rule uses this proposed API. xtermjs/xterm.js#5377 concerns touch interaction. The installed terminal dependency is headless.

## Review records and outstanding coverage

At b71f62ffb, 295 of the 1,070 files with signals had decisions. At 6f5d8edee, all 1,104 files had decisions. Each record describes an operation and points to a relevant check. A file record does not establish that every branch, caller or deployment mode in that file has been exercised.

CI compares decisions with the Git base when available. Restoring the original control flow must retain a review record. To delete an entire module introduced after the inventory was frozen, keep its last reviewed digest, set removed to true and provide a reason and a regression test. This lets later runs distinguish a reviewed deletion from an accidental omission.

Use `removed: true` for a path that no longer exists in the inventory. Retain a current review for a surviving wrapper even if all error handling moved elsewhere. On the first comparison, the Git base can contain signals that disappeared before the inventory was frozen. `reviewBaseRemovals` reads those paths from the original revision, including the old side of renames. The 16 additional records on 25933bbc2 cover 14 retired agent installation or build paths and two moves of error handling.

The distribution check also reads npm locks and shrinkwrap files in the separately checked out agent-commander tree. It inspects interpreter scripts even when their mode is 0644 and follows relative links only to a tracked regular file. The pinned commander revision 5a1a8381c2fb2054ebc04f06d89c6b5baad92868 uses links to share Python sources between its Rust and JavaScript packages. The check permits these links and examines their contents. Static source matching alone cannot prove the behavior of an arbitrary downstream program.

When an agent version changes, compare the exact registry release and its `dist.integrity` with the lock, inspect the release and update `installation-review.json` in the same review. The distribution check rejects unknown versions and changed digests for the listed agents. The archive check compares installed files with the cache entry addressed by that digest. It also checks packages nested below the selected installation and their command links. Run `python3 -IB experiments/issue-4461/verify-package.py` for synthetic corruption and substitution cases and `node --test tests/upstream-agents.mjs` for lock and source checks. These fixture checks do not attest to an arbitrary user installation.

[Qwen Code 0.35.0](https://github.com/QwenLM/qwen-code/releases/tag/v0.35.0) shipped during the December 30 CI run. The npm release retains the `qwen` command and requires Node 22 or later. The image pins Node 26.15.1. The release changes headless flushing and legacy OAuth refresh after sign-out. Keep the adapter's bounded output and cancellation handling and check the installed CLI in all image variants. The five sampled open issue fingerprints were unchanged. The 0.26.1 credential and 0.27.0 ownership probes reproduce historical behavior only.

[Qwen Code 0.35.1](https://github.com/QwenLM/qwen-code/releases/tag/v0.35.1) shipped on December 31. The npm package still exports `qwen` through `cli-entry.js` and requires Node 22 or later. The SDK stream-JSON approval default changed to Ask. The direct CLI calls in `src/lib/agents/tools/qwen.mjs` explicitly select `--yolo` for JSON and stream-JSON. Keep those existing flags. The five sampled issue fingerprints were unchanged.

## Checking review coverage

Run `node scripts/failure-inventory.mjs` to require a decision for every file with a finding, including unchanged files. The previous `--strict` invocation has the same effect. Each executable file digest covers its full source with normalized line endings. Changing the operation inside a try block therefore invalidates a review even when the catch stays identical. Package manifests and lockfiles use their dependency and execution contracts so a release version bump alone can proceed. With `FAILURE_BASE` set, the gate also compares removed paths and earlier decisions against Git. Keep the original triage inventory unchanged.

A file review records the rationale and links a regression suite. It cannot establish that each path ran or that a live deployment recovered. See `tests/issue-4461-inventory.test.mjs` for gate controls and the verification ledger for the scope of test and deployment evidence.

## Upstream checks on 2026-12-30

The command-stream and agent-commander issues in the command ownership section were closed. The latest GitHub releases at initial inspection were Rust builds, including rust-v1.3.0 for start. Use installed JavaScript package versions for JavaScript behavior. Keep the following controls until the corresponding pinned implementations pass them.

- [Start 314](https://github.com/link-foundation/start/issues/314) covered false watcher reattachment after a failed spawn. Run `node experiments/issue-4461/start-watchers.mjs PATH_TO_START_COMMAND`. The published resume-all code reported two reattachments for two negative spawn receipts in 0.48.0, 1.0.4, 1.1.2 and 1.2.1. [JavaScript 1.2.2](https://github.com/link-foundation/start/releases/tag/js-v1.2.2) reports unknown for those failures. The pinned package handles watcher locking and marker verification directly. The control uses a live shell for the marker, changes the attempt, container and log independently, then exercises simulated Docker probes and the published snapshot argument planner. The Linux pipe check remains for older installations until they retire. A surviving shell alone cannot establish Docker stream delivery or a durable footer.
- [Start 300](https://github.com/link-foundation/start/issues/300) and [307](https://github.com/link-foundation/start/issues/307) were closed. [313](https://github.com/link-foundation/start/issues/313) covered lost container start times in 1.2.1. Stock 1.2.2 passes the recovered start time and identity assertions in `experiments/issue-4271/start-command-list.mjs`. Apply the 1.2.1 backport only on that version. Settlement still requires proof of the last writer.
- [JavaScript 1.2.3](https://github.com/link-foundation/start/releases/tag/js-v1.2.3) passes both watcher and identity controls without patches. [Start 318](https://github.com/link-foundation/start/issues/318) remains reproducible with `experiments/issue-4461/start-docker-probe.mjs`. A failed Docker info probe does not establish a daemon outage. Keep the independent readiness check until the stock launcher distinguishes denied access from an unavailable daemon.
- [Anygram 7](https://github.com/link-foundation/anygram/issues/7) closed through [10](https://github.com/link-foundation/anygram/pull/10). The [release](https://github.com/link-foundation/anygram/tree/1302785ac9ce4f880ac8deefe9af1a87f2b288fa) matches the registry gitHead of @link-foundation/anygram 0.6.1. Follow [12](https://github.com/link-foundation/anygram/issues/12) and [consumer contracts 14](https://github.com/link-foundation/anygram/issues/14). The package is pinned only for the offline comparison below.
- [agent-commander 142](https://github.com/link-assistant/agent-commander/issues/142) and [Formal AI 1713](https://github.com/link-assistant/formal-ai/issues/1713) remained open. Verify status receipt and restart tests, agent output and cost parity, and preservation of verified edits on the affected versions before removing any local handling.
- [Box 133](https://github.com/link-foundation/box/issues/133) and [Claude Code 46843](https://github.com/anthropics/claude-code/issues/46843) were closed. Replaying a resumed nested daemon or the affected conversation requires the relevant runtime or session. Closure cannot establish behavior for those deployments.
- The [shared token action](https://github.com/link-foundation/.github/tree/main/actions/resolve-github-token) exists. Its input and output definitions lack this repository’s separate administration opt-in and deletion capability. The [artifact extraction report](https://github.com/actions/download-artifact/issues/484) remained open. The action entries in decisions.json record the replacement tests.

## Telegram handoff rehearsal

Run the following in an installed checkout. The CI lint job runs both commands without a bot token.

```sh
node scripts/npm-install-with-retry.mjs ci --prefix experiments/issue-4461/anygram --ignore-scripts --no-audit --no-fund
node experiments/issue-4461/anygram/cutover.mjs
```

The Hive SQLite result queue reopens after editing status 19 on command 18. Anygram imports an equivalent synthetic opening receipt and job key into a private worker journal. Both implementations reject a wrong peer, topic, sender, original command or stale text. A dry run leaves no receipt. Only the active consumer may dispatch the oversized status. The rollback exercises an outstanding final revision, repeated imports, a replaced worker, a rejected stale revision and zero extra sends. Two neighboring /limits commands survive membership abort and replay. The tests compare simulated calls and durable receipts. The old consumer in the transfer test uses Anygram's journal API. Direct SDK calls bypass its writer check.

Keep the existing production adapter and ledger until every handler including callbacks, media and invitations can use the same ownership check across hosts. Freeze intake, drain active writes, back up the authoritative receipt and effect records, and compare a read-only import before transferring one cursor. Verify unresolved writes, task ownership, revisions and cooldowns independently. On rollback drain the new worker, transfer the writer back and retain newer receipts and pending obligations. Stop on any conflict. Real credentials, Telegram history, an independent shared store and recovery of the original scheduler are unavailable here. A live cutover has not been attempted.

## Recovery and cleanup evidence

Run `node --test --test-concurrency=1 tests/issue-4461-{attempt-log,notice-receipts,workspace-removal,probe-evidence,reclaim-estimates}.test.mjs` in Bash. The recovery tests use local files and simulated hosting responses. The controller needs a known byte range for the interrupted attempt, positive upload evidence and a comment handle for the intended target. If a comment create loses its reply, the next pass checks all pages for the same author and receipt before retrying. A retained container can still have a pending notice.

Check for nested repositories, hidden Git index entries, active file handles and changed directory identities before reclaiming space. Confirm the result for each path. Incomplete disk measurements remain partial, and a successful CPU read cannot resolve a memory probe failure. The [verification ledger](../../../dev/log/issues/4461/pulls/4462/verification.md) records the remaining races and the limits of local evidence.

## Queue launch evidence

Run `node --test --test-concurrency=1 tests/issue-4461-{memory-evidence,queue-evidence,queue-retry}.test.mjs` in Bash. Keep the command and status IDs separate through restoration. Treat a missing or contradictory launcher receipt as uncertain. Check the reserved session in the worker inventory before retrying. Only a known preparation failure with verified cleanup may schedule a retry. The manager and Telegram reconstruct retry messages from the validated stages, codes and deadline.

The tests exercise simulated isolation, Telegram and hosting receipts. A process-local reservation serializes admission within one queue. Establishing independent host ownership requires live coordination evidence. The [verification ledger](../../../dev/log/issues/4461/pulls/4462/verification.md) distinguishes the local checks and the missing deployment records.

## Recovering missed merge searches

The bot and hive keep a verified search time and the earliest outstanding merge time per hosting service and query in `merged-pr-sweeper.json`. Normal sweeps still overlap 24 hours and leave the newest five minutes to the merge process. After downtime or a failed search, the next run also covers the gap back to the saved time. A manual `--since` query leaves those times unchanged. Before the first recorded window, only the normal lookback and explicit backfills are available.

Run `node --test tests/issue-4461-merged-window.test.mjs` to reproduce three missed searches and a restart. Partial, changing or duplicate GitHub pages leave the window open. A search over 1,000 results splits into disjoint time ranges. If a single second exceeds the cap or the sweep reaches its 40-request search budget, narrow the scope and verify the missing interval before advancing it. A corrupt state file requires restoring the last verified copy. Deleting it resets the activation time and loses pending work.

### Comparison on 228351190

The [image workflow](https://github.com/link-assistant/hive-mind/actions/runs/52876847962) returned changes in 31 repositories. The source manifests still leave two packages unmapped. Retain the first comparison above for the recurring issue numbers. The following checks cover the additional sampled reports and releases.

- [Start 1.2.4](https://github.com/link-foundation/start/releases/tag/js-v1.2.4) distinguishes denial from transient Docker readiness failures. Its five tests for [318](https://github.com/link-foundation/start/issues/318) passed with an offline Docker client. Use native watcher receipts. Keep recovery checks for earlier clients until the oldest installed fallback supports the same observations.
- [Agent Commander 0.30.0](https://github.com/link-assistant/agent-commander/releases/tag/js_0.30.0) separates reasoning and summaries from final answers. The adapter still checks terminal status and exit independently. The installed CLI reported 0.30.0 and all four process fixtures passed. Reports [159](https://github.com/link-assistant/agent-commander/issues/159), [160](https://github.com/link-assistant/agent-commander/issues/160) and [161](https://github.com/link-assistant/agent-commander/issues/161) cover incomplete WAL inventory, shared terminals and surviving processes. Never authorize termination or database retirement from these observations alone.
- [OpenCode 2.7.0](https://github.com/anomalyco/opencode/releases/tag/v2.7.0) changes the final newline of opencode api. The adapter does not invoke this command. Use the pinned CLI and exercise the run adapter. No selected version uses the sampled Node alphas, dotenvx release candidates, Qwen and Gemini previews or nightly builds, or Copilot prereleases.
- The [codec release](https://github.com/link-foundation/lino-objects-codec/releases/tag/js_v1.3.6) and link-foundation/lino-objects-codec#124 concern development and publishing dependencies. The launcher resolves 1.3.6 independently from the commander alias. Meta-language 3.5.1 is a Rust release. The npm lock contains 0.46.0. The pnpm releases concern downloads and package installation. The locked graph sequencer does neither. Corepack-selected package managers in user workspaces require a separate version check.
- isaacs/minimatch#371 concerns nested brace expansion. The reviewed CI path filters do not use that pattern. nodeca/js-yaml#824 concerns dumping large strings. The default secret scanner formatter does not request TAP serialization. Keep these decisions conditional on the selected patterns and formatters.
- mafintosh/tar-stream#169 requests stream creation, jaredwray/cacheable#1825 concerns cache-manager wrap, formatjs/formatjs#3830 concerns a dashboard and link-foundation/anygram#15 concerns future language support. No selected adapter or runtime path depends on these features. The sample does not prove full transitive coverage.

### Image release downloads on December 31

The three Linux images need the stock opam executable alongside the existing Box switch. Reviewed [2.6.1](https://github.com/ocaml/opam/releases/tag/2.6.1), 2.6.0 and its release candidate. Use the latest stable release and the SHA-256 values published with all seven Linux assets. The requests for XDG paths (3766), implicit init (5395), semver constraints (2976), epochs (3537) and completion setup (6427) in ocaml/opam concern configuration and solving. Installation only checks the binary version. It must leave the switch and startup files alone.

The image maintainers own the digest list in scripts/install-image-opam.sh. Refresh it with the release ID for each asset on version bumps. Curl bounds transient retries and the installer permits one alternate read through the release asset API. Both paths require identical verified content. Drop the extra download when the full Box image guarantees that verified opam version on PATH across all variants. The workspace test covers permission denial and invalid bytes. The running-image checks exercise the real tool.

The [Qwen TypeScript SDK release](https://github.com/QwenLM/qwen-code/releases/tag/sdk-typescript-v0.1.66) bundles CLI 0.35.1. The adapter invokes that CLI directly with JSON or streaming JSON output. It does not load the SDK. The five tracked issue fingerprints were unchanged.
