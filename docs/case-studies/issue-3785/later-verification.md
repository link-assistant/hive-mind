# Issue 3785 later runtime and release verification

[Return to the investigation and reproduction guide](README.md).

Claude's pinned release can rehydrate capabilities after local cleanup:
[`syncClaudeAiSkills`](https://code.claude.com/docs/en/settings-reference#syncclaudeaiskills)
and [`syncClaudeAiPlugins`](https://code.claude.com/docs/en/settings-reference#syncclaudeaiplugins)
default to account sync, while
[`disableClaudeAiConnectors`](https://code.claude.com/docs/en/settings-reference#disableclaudeaiconnectors)
defaults to allowing cloud MCP connectors. Admission now requires explicit
`false`, `false` and `true` respectively, plus environment values disabling
connectors and official-marketplace auto-installation. Repair-disabled launches
reject even a missing settings file; enabled repair seeds or merges these
values without touching auth/history or unrelated security/provider settings.
Managed settings that explicitly enable account sync, connectors or either
environment switch also reject admission before user repair, without changing
administrator files. Restored `plugins/synced` payloads are removed
through the validated repair path.

The first ten cloud regressions all failed before implementation, and a separate
restored-payload regression reproduced its discovery gap. Three additional
regressions reproduced managed-policy overrides. All sixteen final cloud
cases and the expanded 260-case surrounding selection pass, including a real
`configure-claude` subprocess writing only the selected disposable native home.
Both configuration helpers now resolve `CLAUDE_CONFIG_DIR` consistently with
admission. All three image definitions carry the connector environment pin;
their existing configuration command supplies the settings pins. This verifies
local policy and command routing. Authenticated native account rehydration,
complete search-path attestation and the full image lifecycle matrix remain
unverified and required.

Coolify previously kept `tail -f /dev/null` alive after Hive Mind startup failed,
and did not validate the restored home before offering its setup terminal.
Its startup now runs the installed read-only runtime verifier before checking
GitHub setup or starting Hive Mind. A failed gate exits immediately, and a later
Hive Mind failure preserves its nonzero exit status. Clean unconfigured
deployments retain the existing setup terminal. Five regressions execute the
actual shell payload with mocked external commands; all fail before the change
and pass afterward. These tests verify startup ordering and failure propagation,
not full packaged Coolify boot, canonical-storage validation or migration.

The completed local default-suite run passes all 710 selected files. That run
started before the cloud-policy edits; the later 260-case focused run covers
those changes separately. The five deployment tests are an additional run.

![Synthetic before and after limits layout](evidence/display-comparison.png)

Agent 0.27.0 and OpenCode 1.19.4 have separate native XDG data/config roots.
Their Docker tasks now mount the selected host data directory at the native task
data path, rather than starting with private auth/history. The directory carries
credential replacement, deletion/recreation, native conversation storage and
sidecars. Agent's legacy executable cache inside that directory is masked by a
private non-executable tmpfs; its pinned native implementation prefers `rg` on
PATH. Local Docker search execution with that mask now passes; the actual packaged-image run still requires CI.
OpenCode is now pinned in all three image definitions, both layout-dependent
tools are excluded from image auto-updates, and the installed runtime gate checks
both exact versions in disposable state.

Preparation rejects unsafe ancestors and unavailable backing. The launcher
records device/inode identity, verifies the daemon mount source, and passes a
structural identity marker. Agent/OpenCode check it before validation and after
preflight/provider setup, then immediately before fresh/resumed native execution.
A different data directory, replaced directory inode, configuration/cache/state
overlap, linked explicit config, OpenCode inline auth or a private OpenCode DB
rejects execution. Router tasks receive no vendor data directory or identity.
This marker is admission metadata, not an authenticated security boundary. Host
launches without a marker and in-flight path changes still need the complete
canonical authority contract.

The initial directory tests failed 10 of 13 cases before implementation; four
additional tests reproduced cache/state overlap and linked-config bypasses.
The final focused selection passes 28 tests. The real local Docker gate executes
the production mount planner, namespace resolver and installed-validator source
with two concurrent synthetic filesystem participants. Both tools pass host and
task atomic replacements, peer history-marker visibility, unlink/recreation,
private redirection rejection, and Agent's private executable-cache checks.
The same gate is required inside both packaged-image daemon layouts; this
new gate still needs its first packaged CI execution. The preceding cloud and
Coolify changes passed both image builds and post-boot checks in
[run 40315657485](https://github.com/link-assistant/hive-mind/actions/runs/40315657485)
on `4c96f79544c327bd908c565472fce365c41be312`.

A separate bounded loopback-provider experiment executes the actual installed
Agent and OpenCode entrypoints with private participant homes/config/cache/state
and one shared data root. Native task A writes a conversation; the host atomically
replaces synthetic API credentials; native task B resumes A's session, sends its
prior messages and reads the replacement credential. Both pinned tools pass.
OpenCode's earlier finite-deadline failures were a harness error: its
[native run command reads piped stdin to EOF](https://github.com/anomalyco/opencode/blob/v1.19.4/packages/opencode/src/cli/cmd/run.ts#L417),
so the harness must close its unused input pipe. This is not an upstream startup
defect. The experiment remains in `experiments/issue-3785/probe-xdg-native-storage.mjs`;
Docker backing checks remain in `probe-xdg-docker-storage.mjs`. Structural output
is retained in `evidence/xdg-storage-probes.txt`. These probes do not establish
OAuth refresh serialization, native auth writes, concurrent native Docker
sessions, the other four CLI projections, allowlist migration, or release/deploy
lifecycle gates. All corresponding acceptance rows remain unfinished.

The packaged Docker job used to be restricted to pull requests. Automatic and
manual release jobs depended on it but permitted `skipped`, so publication could
proceed without executing the image tests on the release commit. Its condition
now includes every main-branch publication candidate, including test-only code
changes and manual releases with no detected diff. Both publishing jobs require
the Docker result to be exactly `success`. Docs-only main pushes and PR image
selection keep their prior behavior. A regression evaluates the actual trusted
workflow conditions across those event/result combinations: four cases fail
against `4c96f7954`, and all five pass with the updated conditions. Existing
release-order, cancellation and credential-preflight tests also pass. The
retained experiment replays an earlier workflow without changing the checkout.
This enforces the currently implemented image gates before publishing; it does
not supply the unfinished native refresh/history, contamination, migration or
full deployment matrix. Actual publishing is intentionally not exercised from
the issue branch.

The pinned Linux Claude 2.1.310 binary supports an independent credential root,
`CLAUDE_SECURESTORAGE_CONFIG_DIR`. An explicitly empty value selects
`HOME/.claude`, even with a relocated `CLAUDE_CONFIG_DIR`; native paths normalize
Unicode to NFC. This is also described in an
[upstream documentation issue](https://github.com/anthropics/claude-code/issues/79223).
Three regression tests reproduced `/limits` selecting the wrong credential path.
The resolver now follows these native rules; all 18 limits regressions pass,
and the wider focused cache/display/Router/Telegram selection passes too.

A bounded native probe creates only synthetic credentials in disposable state,
then executes `auth status --json` and `auth logout` with a minimal environment.
Status selects the independent root, and logout removes its credential while
leaving the private configuration and conventional default credentials unchanged.
The explicitly empty selector selects the conventional store as expected.
`experiments/issue-3785/probe-claude-secure-storage.mjs` retains the probe, with
structural output in `evidence/claude-secure-storage.txt`. This verifies Linux
status/logout selection, not fresh entitlement, login, refresh coordination,
Docker credential projection or complete conversation persistence. The native
selector makes separate auth/config routing possible; the legacy production
Claude file mount has not yet been replaced.

The 714-file local default run completed 626 files before its process ended
externally. A retained resume script restarts at the interrupted file; all 88
remaining files pass. Together these cover the original selection. The added
release-condition file passes independently, and the later Claude changes have
the focused coverage above. Logs remain local under `/tmp/issue-3785-*`.

The Router credential guard previously watched only conventional Claude paths.
Nine focused cases show eight bypasses before repair and all pass afterward:
selected credential/config roots, relocated account state, a selected settings
helper, and four settings-based path/credential-source redirections. Limits and
the guard now share one native credential-root resolver. Existing Router guard
behavior for transient half-written account state is retained; complete strict
backend admission/audit and all native credential sources remain unfinished.
The broader Router/limits selection passes 47 node tests, including the legacy
guard's 114 internal assertions. No helper or provider request runs in these
fixtures.

Agent's executable-cache mask requires an executable `rg` on the image PATH.
The pinned Box essentials installer does not explicitly install it, and the
Dockerfiles did not add it. Codex supplies a private bundled search executable,
but its private command path was not in the image PATH. The installed runtime
verifier also accepted missing/broken search commands: two reproducing tests
fail before the new check. A real Docker task using the production mask fails
with `spawnSync rg ENOENT` when no image search command is provided.

All three images now install the architecture-matched executable from pinned
Codex 0.164.0 into `/home/box/.local/bin`. The installer verifies both package
versions and actual executable startup before atomic installation; failed
validation preserves an existing executable. Tests cover x64/arm64 selection,
version mismatch, failed/invalid execution and linked destination refusal.
The installed runtime gate checks search startup, and the required two-task
mount gate actually executes search with the production cache mask active.
A small local image built from the cached Node base and the real bundled `rg`
passes both tool-directory probes, including search in both Agent tasks. This
is a local Docker proof, not a completed Box-image or native Agent lifecycle
matrix. The focused storage/search/detector selection passes all 37 cases.

The real change detector also skipped `scripts/install-image-package.sh` updates.
A reproducing throwaway-repository test records `docker=false`; image installer
scripts now select the required Docker gate. Both installer paths are covered.
Structural evidence is retained in `evidence/image-search-runtime.txt`.

Gemini and Qwen also had unpinned image installations and remained automatic
update targets despite the version-specific storage inventory. Six regressions
reproduce missing version admission and update exclusions; the expanded related
selection passes 54 cases after pinning Gemini 0.65.0 and Qwen 0.26.1. The real
installed Agent, OpenCode, Gemini, Qwen and search commands pass a bounded
version probe in disposable state. All six tool pins are preserved by image
update exclusions. This is version admission, not the native storage matrix.

A later 719-file full local run stopped at file 166: the usage-cache credential
rotation regression observed unchanged inode, size and mtime/ctime after a
same-size in-place rewrite on the container filesystem. A finite twenty-rewrite
regression reproduces stale reuse before repair. Generation comparison now adds
a SHA-256 digest read through a bounded regular-file descriptor (maximum 1 MiB),
refuses linked/nonregular inputs and never logs bytes or digests. All 26 focused
cache/limits cases pass after repair. The failed full run is not counted as a
pass; a new complete run was started. Evidence: `evidence/cache-generation.txt`.

The external-auth worker now uses the packaged
`src/shared-auth-refresh-lock.lib.mjs` primitive instead of wrapping its entire
process in an experimental shell lock. It validates a private canonical
directory and regular single-link lock, acquires a stable inode through a
parent-owned descriptor and Linux `flock`, and rechecks identity before commit.
It never deletes the lock. Ten tests verify independent-process generation
rereads, one predecessor exchange, forced owner death, rejected operations,
bounded/cancelled waiters and unsafe/replaced lock refusal. The actual native
two-container negative and positive controls were rerun against this module;
without locking both workers exchange G0, with locking exactly one does and
both native clients use G1. This is a reusable primitive plus an experimental
consumer. It does not coordinate a native or host writer that bypasses it,
replace production exec, or establish immediate cache invalidation. A5 stays open.

Native Codex run [40360472411](https://github.com/link-assistant/hive-mind/actions/runs/40360472411)
at `24ef9e65afed8a372df00f8f24190896dd00529b` passes the additional synchronous
request-provider controls. All nine manager cases reproduce their defect before
the corresponding patch and pass afterward; the full CLI builds and passes
status, replacement, logout, API-key reauthentication/peer status and refusal.
Seven descriptor-storage tests also pass. This verifies the experimental source
adapter, which remains outside production. Other native writers and complete
refresh crash semantics still need implementation and verification.

Rollout recovery had a separate data-loss race: legacy migration checked for a
name before overwriting it with rename/copy, and stopped-container recovery copied
over concurrent canonical writes. New tests reproduce both paths. Publication
now stages and syncs a private copy on the destination filesystem, then links
without replacing an existing name. It retains original migration directories
and durable conflicting recovery snapshots. A linked destination refuses admission.
Three more regressions reproduce rejected compressed/reverted native filenames.
The matcher now accepts all four pinned native formats by stable thread identity.
All 37 focused cases pass. A bounded real Codex Docker probe reads and resumes
synthetic prior content before and after actual stopped-container recovery for
all four formats; it resets original bytes after the control so native resume
cannot hide a format error. Evidence and limits are recorded in
[evidence/rollout-preservation.txt](evidence/rollout-preservation.txt). Full native
history/index/SQLite authority and execution-home cleanup remain unfinished.

A further real native probe reproduces private writer locks admitting two owners
of one thread and native archiving moving history out of canonical storage.
Fresh task scopes now share `sessions`, `archived_sessions` and
`thread-writer-locks`; Docker projects all three host directories and refuses
unavailable or linked history storage. Recovery preserves archived location.
All eight new regressions pass, and the surrounding selection passes 41 cases.
Real Codex 0.164.0 now refuses the second writer and preserves archive/read/
explicit-unarchive/resume across fresh configurations. Both bounded native
probes are required by CI, and packaged host/nested backing gates now exercise
all three directories. Full indexes, SQLite, maintenance coordination and
successful execution cleanup remain open under A9.

The next actual-request control finds a limit in the passing manager tests.
Native CI run 40370836766 builds the coordinated CLI and passes every manager
case, but its downloaded executable still sends an auth-required model request
without Authorization after canonical logout. Two live clients reproduce this
in both API-key and managed ChatGPT modes; atomic G1 replacement and G2 recreation
work. The provider's missing-auth fallback is the traced cause. The exact-source
guard compiles in run 40376400046 and its actual-request positive control passes
for both modes/peers, including malformed/unsafe/logout refusal and repaired
authority. Run 40384255301 also verifies all eight provider-override refusals and both
stock metadata controls. Alternate constructors and production integration remain open.

Sharing native SQLite alone also fails the named-thread disposal control:
`thread/read` can retain the name, but a fresh native `thread/resume` loses it
without the session index. The experimental index selector routes native scans,
appends and removal into one private authority with stable locking and synced
atomic rewrites. Five standalone tests pass, including rewrite/append contention
and forced owner death. Run 40376400046 compiles the full CLI, passes all 20
selected upstream/index tests and verifies real name/read/resume and peer
updates after both configurations are disposed. Production keeps its current native CLI;
A1/A5/A9 and the full lifecycle matrix remain open.

Three additional regressions reproduce history I/O errors being treated as an
absent rollout and failed inspection being cached as successful. Only ENOENT
now permits missing-history behavior; EACCES/EIO refuse resume/recovery on every
attempt before copying or dropping the resume identity. All 28 surrounding
tests pass. Structural evidence is in
[evidence/native-request-and-index.txt](evidence/native-request-and-index.txt).

Prompt recall is another independent native history store. The pinned
`CODEX_MESSAGE_HISTORY_HOME` experiment adds stable directory locking and
streamed atomic publication without a private `history.jsonl`. Native TUI
logical IDs survive data replacement; bounded batch continuation retains row
offsets across publications. The focused harness reproduces split/lost history
and passes 14 repaired controls, including eight concurrent appends, owner
death and 141-row pagination; all 12 upstream tests pass. It uses exact native
history modules with only two passive config value types stubbed after the full
transitive compiler hits its 1 GiB limit. Run 40384255301 separately compiles
the actual native crate/full CLI and passes those 14 controls and 12 tests.
The downloaded CLI still reproduces unsafe-history model execution through the
TUI; the pinned ordering repair awaits native compilation. Remaining writers
and production integration stay open. See [prompt-history evidence](evidence/native-message-history.txt).

The next actual Qwen CLI control preserves the native OAuth-sunset refusal,
then reproduces independent API-key model execution despite selected canonical
OAuth authority. The strict zero-request test fails before the new pinned
provider-factory guard and passes locally afterward. Five alternative provider
modes, six OAuth overrides and 15 retained-provider methods refuse; the
no-selector CLI still completes its synthetic loopback request. Current
API-key/Coding Plan canonical storage remains open. See the native-Qwen
experiment README for exact commands and boundaries; fresh CI is required.

The latest Gemini terminal experiment preserves actual restorable tool metadata
and its Git/conversation history after complete private-home disposal. It also
reproduces an approved edit running with damaged metadata and binds the actual
native writer before approval and execution. Healthy restore, live refusal and
fresh startup refusal pass; 26 API scenarios / 30 native process results and
seventeen byte-identical reconstructed native files provide separate evidence.
See [terminal restore controls](evidence/native-gemini-restorable-controls.txt).
Remaining history/lifecycle coverage, migration and production installation
remain open. The preceding pushed commit 40db3a6e3c0 passes all eight
workflows, including all four Gemini jobs, three compiled Codex jobs, 739 default
files, both integration files and packaged host/nested Docker checks. See
[exact-commit CI evidence](evidence/ci-40db3a6e3.txt). The new stage requires fresh CI.

All five Node 24 Gemini jobs subsequently pass at `5abb937c55b2` in run
[41153757108](https://github.com/link-assistant/hive-mind/actions/runs/41153757108),
including terminal restore, live refusal and startup refusal. The complete
2933-line workflow log and all 275 terminal-restore artifact files are preserved.

A separate actual ACP experiment reproduces four defects: an approved edit
without a checkpoint, restore leaving later messages in the next model request,
the restored prompt disappearing on a third CLI reopen, and checkpoint listings
showing `Unknown` instead of the saved name and tool. The native ACP
writer now awaits its checkpoint before approval, applies restore to the actual
chat/recorder, preserves context and user turn boundaries, and lists validated
checkpoint names and tools. The full
three-process restore and prior audit retention pass, alongside live/startup
metadata refusals and unselected private recording. Native `replace`, automatic
edits, cancellation and both restore listings also pass locally. See
[ACP restore controls](evidence/native-gemini-acp-restore-controls.txt). All six
Node 24 Gemini jobs pass at `b44086a4cd2d`, including the four strict ACP before
controls and fresh eighteen-stage reconstruction. See
[ACP CI evidence](evidence/ci-b44086a4c-gemini.txt). The remaining writers,
lifecycle, migration and production integration are still required.

The terminal has the same checkpoint turn-coalescing defect: after restore and
another complete private-home disposal, a third terminal's actual model request
loses the original prompt. A strict interactive-resume control fails before
`apply_terminal_durable_history.py` preserves the actual context/user boundaries.
The reconstructed nineteen-stage package passes the three-terminal control,
retains the prior audit byte prefix and checkpoint, and preserves native tool
replay. See [terminal reopen evidence](evidence/native-gemini-terminal-reopen-controls.txt).
The separate automatic startup-prompt/resume race also has a strict actual CLI
reproduction: its final request arrives before resumed history. A selected
admission barrier now waits for the actual native resume call to finish before
admitting automatic or interactive prompts. The fresh twenty-stage package
passes both prompt paths, ACP restore and metadata refusals. See
[startup admission evidence](evidence/native-gemini-terminal-resume-controls.txt).
Both terminal source repairs still require fresh Node 24 CI; failed/interrupted
resume and complete production lifecycle coverage remain unfinished.

All eight workflows also pass at `5abb937c55b2`, including 739 default test files,
both integration files, packaged Docker verification and all three compiled
Codex jobs. See [CI evidence](evidence/ci-5abb937c5.txt). That commit precedes the
ACP and third-terminal repairs and does not verify those later changes.

Actual headless edits expose another missing writer in both native engines.
Each engine completes `write_file` and inference before the strict checkpoint
assertion fails. Registering both headless schedulers with the actual native
pre-edit writer makes the complete headless-edit/ACP-restore/headless-resume
cycle pass through two private-home disposals, with restored original model
history and retained audit. Both engines also pass live/startup metadata refusal
and original private-history controls. Twenty-one checked stages reconstruct
seventeen identical native files. See
[headless checkpoint evidence](evidence/native-gemini-headless-controls.txt).
This stage still needs fresh Node 24 CI and production integration.

The actual native child executor also refused healthy canonical recording:
its default recursive mkdir created the parent-session directory with mode
`0755`. The checked allocator now creates that directory with mode `0700` and
registers its native conversation anchor. Real root delegation, child edit,
child completion and root continuation retain both full canonical transcripts.
After deleting the complete private home, fresh discovery and root resume retain
the child result and prior audit. Unsafe directory permissions, symlinks and
parent replacement refuse before child inference or edits. Twenty-two checked
stages reconstruct seventeen identical native files; see
[child recording evidence](evidence/native-gemini-subagent-history.txt).
Child checkpoint/restore and the broader lifecycle criteria remain unfinished.

All eight workflows pass at `b44086a4cd2d`, including the complete default and
integration suites, packaged Docker verification, six Gemini jobs and three
compiled Codex jobs. See [complete CI evidence](evidence/ci-b44086a4c.txt).
That pushed commit precedes the terminal reopen/admission, headless checkpoint
and child-directory repairs; those newer changes still require fresh CI.

Actual native delayed/interrupted history admission now has separate
[reproduction and verification evidence](evidence/native-gemini-admission-interruption.txt).
A real terminal waits on the inspected canonical lock with no provider request
or protected-state change; releasing it retains resumed history, while killing
and reaping it permits a healthy fresh recovery with unchanged prior audit.
The earlier package fails the delayed original-history assertion. This covers
startup/discovery lock admission; asynchronous resume, publication interruption,
physical power loss and production integration remain unfinished.

All six Gemini jobs now pass at `533cc3a20c01`, including terminal admission,
both headless engines and canonical child recording. All 272 ACP artifacts,
nine strict before failures and fresh twenty-two-stage reconstruction are
preserved; see [Gemini CI evidence](evidence/ci-533cc3a20-gemini.txt).
This supersedes the earlier pending-CI statements for those specific stages.
The newer admission interruption controls still require fresh CI.

A separate actual CLI regression finds valid audit rollback silently removing
a previously recorded tool call/result while inference completes. The
history helper now retains its observed inode and complete byte-prefix digest
across operations, refusing valid rollback and same-byte inode substitution.
The actual CLI refuses with protected complete audit and project edit intact;
a legitimate native discovery peer's appended summary remains usable by the
original live terminal on its next inference. The full 69 storage checks and
fresh twenty-three-stage reconstruction pass locally; see
[conversation evidence](evidence/native-gemini-conversation-evidence.txt).
This process-local witness does not establish fresh-process rollback detection
or complete the production/lifecycle requirements.

Actual terminal and ACP streaming expose a further failure: they deliver the
answer before recording rejects the rolled-back audit. A twenty-fourth checked
stage validates retained evidence before model dispatch and each response chunk,
and always settles dispatch serialization even if error cleanup also refuses.
Both strict native before controls fail after healthy editing; repaired terminal
and ACP refuse response delivery and a subsequent real prompt without a third
model request or protected-state changes. See
[streaming evidence](evidence/native-gemini-stream-admission.txt).

The actual ACP/restore CI job passes these twenty-four source stages at
`e375e9df5070`, including strict before failures, actual refusal, fresh package
reconstruction and interruption controls. All 418 diagnostic files are retained;
see [source-stage CI evidence](evidence/ci-e375e9df5-gemini.txt). The overall
workflow fails four earlier-stage suite-selection checks, corrected separately.

All eight workflows pass at the preceding pushed head `533cc3a20c01`, including
739 default test files, both integration files, installed host/nested Docker
checks, six Gemini jobs and all three compiled Codex jobs. See
[complete CI evidence](evidence/ci-533cc3a20.txt). Those runs precede the new
interruption controls and evidence/streaming repairs; fresh CI remains required
for them, and the complete production acceptance inventory remains open.

Child checkpoint verification also passes in both actual native headless engines:
a real generalist edit leaves canonical pre-edit metadata, a fresh ACP parent
restores project/model history after complete private-home disposal, and a third
native CLI resumes after deleting the second home. Both complete audit prefixes
are preserved. This extends lifecycle coverage without another source patch; see
[child restore evidence](evidence/native-gemini-subagent-restore.txt). Direct
child continuation and complete production acceptance remain unfinished.

Two actual concurrent generalists also pass in both engines. A finite provider
barrier requires both real requests before either response; both native edits,
results, full child conversations and distinct checkpoints are retained. After
whole private-home disposal, fresh parent discovery/resume retains both child
results, both edits and all three complete audit prefixes. Unselected private
controls preserve their original storage. All six Gemini CI jobs pass at
`8f9ca8867a`; all 461 artifacts and 70 network logs without errors are retained.
See [concurrent child evidence](evidence/native-gemini-concurrent-children.txt)
and [concurrent CI evidence](evidence/ci-8f9ca8867-gemini.txt).
Direct child continuation and the complete production inventory remain open.

All six Gemini jobs pass at `e51270e05e88`. The stage-specific suite correction
resolves the four earlier CI failures, and both full child-edit restore cycles
pass in CI. All 445 ACP files, 72 controls and 66 network logs are preserved;
see [exact-head Gemini evidence](evidence/ci-e51270e05-gemini.txt). This precedes
concurrent-child coverage and the following plan repair; complete exact-head CI
and the full production inventory remain required.

Actual Plan Mode also acknowledges an implementation plan that disappears with
its private home. The strict regression reproduces that loss before repair.
A twenty-fifth checked native stage retains checked canonical plan documents
and complete journal generations, integrates real filesystem reads/writes and
updates the restricted Plan Mode policy for the current canonical directory.
The actual CLI now writes, disposes its whole private home, resumes, reads and
replaces the complete original plan while retaining both full generations.
Private behavior and damaged-file refusal remain
covered. See [plan evidence](evidence/native-gemini-plans.txt). Interrupted
multi-artifact publication, alternate writers, remaining task/memory paths and
production installation remain unfinished.

The selected Codex Docker authentication path now binds a dedicated credential
parent and carries its admitted device/inode through launch, capability
preflight, Formal AI configuration and limits reads. Five strict regressions
fail before repair. The actual a3 native executable also accepts a substituted
equal-content root before the new native identity guard; its strict control
fails while five ignored-marker controls pass. Eight native primitive tests
and all 134 related Node controls pass after repair. A real offline Docker
control with that preserved executable and the current production builders
passes root/two-peer replacement, task/root logout, reauthentication and whole
private-configuration disposal. Its file-bind negative control retains retired
bytes and correctly refuses authentication. Both packaged daemon checks now
require this lifecycle control. The new compiled identity guard, optimized and
installed artifacts, default canonical selection, migration and complete
history remain unfinished. See [projection evidence](evidence/codex-docker-auth-projection.txt).

Selected native Gemini now compares launcher-admitted auth/history directory
identities before inference. Both complete-CLI strict controls fail before the
final adapter stage and refuse without provider requests afterward. The actual
installed artifact passes all 38 admission controls and complete marked native
history/resume after private-home disposal; see
[inherited identity evidence](evidence/native-gemini-inherited-identity.txt).

The production Gemini connection validator and task launcher also admit exact
installed native bytes and canonical storage before commands or preparation,
retaining initial authority through final logging, retries and resume. All 26
focused tests pass, alongside 13 admission and 15 production-launcher groups
against the extracted npm artifact with its production dependencies. Those
launcher groups mock command-stream replies; they do not claim complete native
conversation proof. All 767 default test files and repository quality checks
pass, as does the complete fresh native artifact gate, including auth, identity,
ACP, terminal, child-edit and interrupted-plan controls. See [launcher evidence](evidence/native-gemini-launch-admission.txt). Selected
Docker projection, default migration and the complete inventory remain OPEN.

The latest official Claude 2.1.316 still reproduces consumed-refresh-predecessor
reuse after owner death under the strict synthetic provider contract. Both
pinned and latest native versions fail that criterion; no native repair or
supported replay guarantee has arrived upstream. See the
[updated blocker evidence](evidence/claude-2.1.316-owner-death.txt).

### Installed capability lifecycle (PR review 6559288409)

A one-time cleanup was not evidence against recurrence. Three native mechanisms
repopulated the global profiles after deployment probes:

- Codex 0.164+ with only `features.remote_plugin = false` still runs the local
  curated marketplace sync. Every model start cloned more than 500 curated
  `SKILL.md` files into `~/.codex/.tmp/plugins`.
- The stable, default-on `features.apps` attaches the hosted `codex_apps` MCP
  server with `POST chatgpt.com/backend-api/ps/mcp` on every start.
- Claude's account skill/plugin sync downloads account skills into
  `~/.claude/skills` unless `syncClaudeAiSkills`/`syncClaudeAiPlugins` are
  `false`.

The global baseline now pins `plugins = false` and `apps = false` beside
`remote_plugin = false`, alongside the Claude cloud policy. The audit reports
and repairs each of these. It reports catalogs and caches as catalogs, never
as enabled plugins. Task scopes re-enable the Codex loader only privately, and
only for selected plugins.

The new installed-tool gate, `scripts/verify-capability-lifecycle.mjs`, is
required in both Docker daemon layouts.

- **How it runs:** it drives the real installed `claude`, `codex` and `hive`
  with synthetic credentials. A loopback provider answers every Anthropic and
  OpenAI API, OAuth and account host, and only download hosts are tunnelled.
  The provider deliberately answers Claude's account-sync gates as an enabled
  Max account.
- **Phases:**
  - deployment version, login, MCP and model probes;
  - a positive control without the pins, which reproduces account sync,
    the curated clone and hosted connectors;
  - real CLI updates from the previous stable releases;
  - task completion with a private Codex capability scope;
  - root restart;
  - a Router sidecar restart on an internal-only upstream network;
  - a restore from the maintenance archive, followed by the next native start.
- **Checks:** after each phase it requires all of the following:
  - an empty manifest from an independent scanner;
  - a clean strict audit;
  - no capability traffic;
  - canonical auth and history with unchanged bytes and file identity
    (appended history is allowed).

Capability configuration and canonical auth/history are therefore checked
independently. Both local runs pass:

- Run A covered every phase, including the Router restart.
- Run B updated Claude 2.1.315→2.1.316 and Codex 0.165.0→0.166.0 through the
  production updater.

See the [lifecycle evidence](evidence/capability-lifecycle-gate.txt). Neither
`claude install` nor `claude update` changed the canonical credentials under
the gate. The Claude store that was empty after redeploy still needs an
operator re-login.

The first CI attempt at `ffd3c8a4b` stopped before this gate. The preceding
packaged Gemini Docker storage fixture copied `<package>/node_modules` for its
peers, but the release images install the package with Bun, which hoists every
dependency beside the package. The fixture now copies exactly the dependency
packages Node resolves for the peer entry. Both the Bun-installed and
source-checkout launchers pass the actual native Gemini root/two-peer control
locally. See the [installed-runtime evidence](evidence/gemini-docker-installed-runtime.txt).

The next CI attempt at `e1082e83a` reached this gate and stopped in the update
phase. The image pins Codex 0.164.0, so the gate staged 0.163.0 as the previous
release. Codex rewrites `~/.codex/skills/.system` on every version change, and
the 0.163.0 stock skills differ from the pinned 0.164.0 manifest. The
production audit therefore refused launch with the typed stock-baseline error,
which is the intended fail-closed behaviour. The local runs had used 0.166.0,
whose previous release (0.165.0) matches the pin, so they did not hit this.

The gate now accepts only that typed refusal, and only while the staged
release's skills are still materialized and that release differs from the pin.
Every other check still runs, and every later checkpoint requires a clean audit.
Local Run C reproduces the CI versions and passes. One production consequence
remains: the idle updater installs `@openai/codex@latest`. If a future release
changes its stock skills, Hive refuses Codex launches until the pin is updated.

The CI run at `24d6198f3` passed every host-daemon gate, including the full
capability lifecycle gate. Its nested box-dind variant stopped at the first
peer that requested `--memory`: the nested daemon's cgroup v2 parent is in
threaded mode, so runc refuses the memory controller. Production never passes
`--memory` at launch (it applies configured limits with `docker update`), so
only the gates were affected. The gates now probe the selected daemon once.
They keep `--memory` where it is accepted and otherwise announce a fallback to
the finite data ulimit that every peer already has; any other failure stays
fatal. See the [nested-daemon evidence](evidence/nested-daemon-cgroup-memory.txt).

The rerun of the run at `4ac2e5ff8` passed the host-daemon Codex auth, Claude
auth and Claude history gates. It then failed refresh scenario E (a revoked
grant): the provider served one model request with the expired G60 access token.
On the nested development daemon it happened in 1 of 6 runs before the change
and 3 of 10 after it. Each time, a native process reused its in-memory expired
token after a peer's rejected grant had cleared the shared store. The pinned binary treats a cleared `expiresAt: null` as
unexpired. The exact internal path has not been isolated. The real API refuses
expired OAuth access tokens with 401, but the synthetic provider served them.
It now refuses them in the same way and counts the attempts separately. The
other scenarios must contain no such attempt. Scenario E still requires zero
served requests and re-authentication everywhere. All 10 local runs pass. In the
three that reproduced the race, the attempt was refused, and the root and both
peers reported "OAuth session expired and could not be refreshed". See the
[revoked-refresh evidence](evidence/claude-revoked-refresh-stale-request.txt).

[CI run 41425746071](https://github.com/link-assistant/hive-mind/actions/runs/41425746071) at `078d2338e` (docker-pr-check job 125265324264)
passed every gate on both daemon layouts: Codex auth, Claude auth, Claude
history (with its negative control), Claude refresh, Gemini, and the full
capability lifecycle gate P0–P7 including the Router restart, with no phase
skipped. The nested variant announced the memory fallback and reproduced the
scenario E race once: one expired G60 request was refused, zero were served,
and re-authentication was required everywhere. The host variant refused none.
These results close P1b and P2a–P2d in the [requirements](requirements.md).

Two later CI failures were fixture defects, not product results. At
`882d9140f` the optimized linux-arm64 Codex package's SQLite recovery probe saw
the native app-server exit before `initialize`. The next run passed the whole
step, and the step now captures bounded native stderr if it recurs (see the
[arm64 recovery evidence](evidence/native-codex-arm64-sqlite-recovery-deadline.txt)).
At `942062ecb` the native Codex owner-death probe's synthetic proxy crashed on an
unhandled `ECONNRESET` from a refused CONNECT tunnel. Every synthetic proxy,
including those in the required Claude history and refresh gates, now handles
tunnel socket errors. A reset regression test and a static guard cover this
(see the [CONNECT reset evidence](evidence/connect-socket-reset.txt)).
