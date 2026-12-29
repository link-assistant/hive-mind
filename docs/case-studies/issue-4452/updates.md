# Controlled root updates

The 2.63.3 installation has Bash as PID 1 with a bot and tee pipeline. Ending a pipeline can end the root. Do not signal that bot to migrate. Check `command -v hive-manager`, `hive-manager deploy --help` and `hive-manager deploy --name hive-mind in-place status`. On a host missing the manager install a reviewed release containing this command with `npm install --global @link-assistant/hive-mind@VERSION` using Node 24.15 or later. Use the same version on the SSH host. Check the instance name, currently mounted state, workers, queued work, logs and credentials first.

For an unsupervised deployment, pause intake, drain queue, retries, monitors and active tasks. Preserve worktrees, mounted state, history and the old image. Back up the state with writes stopped. Use the normal guarded replacement procedure once, retaining the original deployment flags, mounts and bot configuration, appending `apply -- hive-manager in-place supervise`. This custom startup is for a dedicated Telegram root. Configure via the environment or mounted files. It does not start an X bot or orchestrator sidecar. Never bypass exit 75. Recheck the process tree, state bind and status. A control socket error means no supervised replacement was attempted.

## One operation from three locations

Replace VERSION with an exact published version with controller protocol and state version 1. Use the same command suffix on any entry point.

```sh
hive-manager deploy --name hive-mind in-place plan VERSION
hive-manager --host operator@docker-host deploy --name hive-mind in-place apply VERSION
hive-manager in-place status
hive-manager in-place verify
hive-manager in-place rollback
```

The last three run as box inside the same root. Use the deploy prefix on the host. Plan reads installed tool versions, controller and manager releases, dependency requirements and installed versions. It reports the requested release separately. The installed CLI probes use the selected controller PATH. On Linux a running binary is matched by device and inode. A process name alone, a script under an interpreter, an inaccessible executable or a replaced binary cannot verify a running tool version. Inspect any unknown versions before proceeding. Check the reported Docker image tag against the release in the worker, especially for custom or mutable tags. Apply stages the complete npm package and private dependencies in a new persistent directory with install scripts disabled. It probes the declared contract, Node engine, bot version, dry run and selected host and tool readiness. A controller needs a successful poll with durable intake, restored queue, dispatch and monitoring to report healthy. The supervisor repeats the probes before committing the activation and on verify. If the candidate fails, status retains the primary diagnosis, the restored version or a separate rollback failure. Independently use deploy smoke for each configured provider. Global CLI installations, the control client and the stable supervisor stay at the image version. New controller children use the staged package path. Detached workers retain their original paths. Docker workers use their configured image. Retain old installs for resume. Drain for incompatible state changes, worker image changes, runtime or global tool upgrades, helper services and sidecars.

### Selecting components and verifying access

Use the same optional final argument on both plan and apply. For example, to stage a private copy of the issue downloader for new controller processes, run the following commands in the root.

```sh
hive-manager in-place plan VERSION gh-load-issue@0.3.2
hive-manager in-place apply VERSION gh-load-issue@0.3.2
hive-manager in-place verify
```

Supply a comma-separated list of registered gh- helper names with exact versions. Each apply defines the complete private selection. Omitting the list returns new children to the release and image defaults. Only selected executables enter the private PATH. The supervisor verifies the package, entry point and reported version before and after cutover. A broken launcher blocks the switch. Rollback restores the previous PATH and helper selection. During local testing the published issue downloader failed under dash and passed using the private Node launcher.

Set `HIVE_MIND_CONTROLLER_HOSTS` to a comma-separated list of github, gitlab and bitbucket in the supervisor environment. By default it checks GitHub plus GitLab and Bitbucket when their tokens are present. Use an explicit list for a GitLab CLI login or a deployment without GitHub. Plan reports the selected accounts' authentication states without credential output. Failed probes block activation. Select required tools by registry ID with `HIVE_MIND_CONTROLLER_TOOLS`, for example `codex,claude,antigravity`. Inventory includes agy and glab. Verify compares the installed CLI version with any specified image pin and probes Codex and Claude login status. Other tools without an implemented noninteractive status check remain unknown until authenticated task launch. Exercise them with the deployment smoke check before accepting the update.

The manager client, supervisor, runtime and sidecars cannot change their own loaded code safely. Agent installations may own shared configuration, and worker images and the patched launcher are part of the resume environment. Plan lists these under `drainAndReplace`. The supervisor rejects them as private helper selections. Keep them installed until every active and resumable worker has drained or been preserved. Then follow the guarded replacement procedure above.

### Ownership and recovery

Only the supervisor owns the private socket and activation journal under the bot state directory. It refuses overlapping changes, requests a quiet point, stops polling and dispatch, waits for exit, then starts a single successor. It reuses durable intake receipts, queue snapshots, locks and monitored sessions. The new controller verifies its Telegram identity, restores the queue in saved per-tool order and publishes its state before it polls. A restore error aborts startup so the supervisor can roll back. A successful empty poll establishes the first receipt checkpoint even on a quiet bot. During the polling gap Telegram retains updates. On reconnect, intake checks their timestamps, permissions and receipt IDs before dispatch. No live overlap is supported. Busy means retry after pending activity finishes. Drain legacy bare Screen workers before cutover. The supervisor refuses handover without a current persisted queue and a durable backend, session and matching attempt for each monitor. A disconnected caller can reconnect with status. Never retry an ambiguous apply without inspecting status. Failed startup restores the previous controller after exit. No forced termination of a stuck process is attempted. Inspect the root logs on a deadline or offline state. The selected release changes by atomic rename after health confirmation. A restart reuses the last selection. Recreation requires the same state mount, compatible image and accessible release paths including the initial installation. For a damaged selection, drain, stop writes, back up the directory and restore a known compatible selection and installation before starting once.

## Local handover replay

With start-command and the relevant backend on PATH, run these commands separately.

```sh
node experiments/issue-4452-handover.mjs screen
node experiments/issue-4452-handover.mjs tmux
```

Both passed with start-command 1.0.4 and the patched 1.1.2 package. A detached shell recorded its PID and progress while the supervisor changed controllers. The next owner restored the same execution UUID. The worker finished during rollback, between monitor passes. The restored owner observed the successful exit, edited the original message once and retired the snapshot. Each run uses a temporary state directory and a finite worker. Two requests survive both changes of owner in the real queue and SQLite receipt store, including a retry ahead of an older request. After rollback, the replay releases capacity and checks one launch receipt and one edit to the original card for each request. An injected OOM counter before the switch and a simulated tool recovery after it produce a warning and one linked start comment, updated on completion. Package staging, the polling lease, launch responses, Telegram and GitHub use fixtures.

The automated issue-4452-handover tests run the Telegraf polling loop against an in-memory transport. They check that restoration finishes before polling, restore errors reach the caller, a command arriving after a quiet poll survives the switch exactly once, old backlog stays rejected and invalid queued work fails before reconciliation.

## Verification limits

The subprocess test takes an exclusive polling lease, changes simulated task state between owners and exercises download, schema, crash, concurrency and rollback. Before production use, exercise Docker, Screen and tmux with real detached workers and the deployment's configured auth. Record container ID, PID 1 start time, bot and worker IDs, update receipts, queue order, message IDs, attempt counters, log positions and terminal events before and after each entry point. Complete a task and trigger recovery while switching. Disconnect the client, contend from another entry point and test broken candidates. Reject duplicate polls, 409s, duplicate launches, missing results and changed workers. The local test has no deployment socket or Telegram credentials and cannot certify those live invariants.

## What the version report establishes

| Component                                    | Running evidence                                                                          | Safe update                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Telegram controller                          | Health message, PID and selected release                                                  | Stage a complete release, hand off ownership and verify                              |
| Private CLIs and dependencies                | Package files in the selected release                                                     | New controller children use the selected tree                                        |
| Selected gh- helpers                         | Verified package, binary and private PATH                                                 | Pin registered helpers on plan and apply                                             |
| Base manager and supervisor                  | Base manifest and supervisor PID                                                          | Drain and replace the root. A staged manager does not replace the invoking client    |
| Agent CLIs, start-command and global helpers | Version probe for the installed binary, running version only on matching device and inode | Preserve the current toolchain through resume. Drain before a global replacement     |
| Runtime, worker images and sidecars          | Supervisor Node version, configured image tag and visible processes                       | Verify the actual worker image on launch. Drain before changing the image or runtime |
| Remote manager and unmatched processes       | Unknown from the root                                                                     | Verify independently on the host                                                     |

The Docker verification job runs scripts/verify-controller-handover.sh against the installed candidate without networking or a daemon socket in the test root. Compare the logged container ID, PID 1 host PID, start and restart count before and after rollback. The Screen and tmux replays check the worker UUID, PID and progress, queue order, receipt ownership, warning and restart ordering and terminal edit. Both worker images must provide both launchers. On each backend the host runs the checkout's deployment CLI, and the root runs its installed manager. A runner with OpenSSH server and an unprivileged account also drives the host CLI through a local SSH pipe. Each route issues apply and rollback over the supervisor socket. The log shows supervisor and owner PIDs, health and active counts. Package staging, controller health inputs and remote effects are simulated. This cannot verify production authentication or nested Docker workers.

For a local transport replay run `HIVE_MIND_TEST_SSHD=/usr/sbin/sshd bash experiments/issue-4452-local-container.sh` from the checkout with start-command, Screen and tmux installed. It substitutes only the Docker exec bridge for those routes. Omit HIVE_MIND_TEST_SSHD to exercise just the host and inside routes. The real image harness uses the Docker container ID returned by docker run.

### Local OpenSSH transport

On Linux with an unprivileged account and OpenSSH installed, run `HIVE_MIND_TEST_SSHD=/usr/sbin/sshd node --test --test-name-pattern='host, SSH and container clients' tests/issue-4452-controller.test.mjs`. The test starts sshd in pipe mode for each connection and pins an ephemeral host key. It opens no listening port. The client uses its own temporary key. The controller and manager run locally, with a simulated Docker command and installer. This verifies SSH transport, command quoting and supervisor ownership without connecting to a production host.

The packaged mount check also runs the handover with a detached Docker worker in each disposable root. It uses the locally loaded Debian Node image, a fresh task data directory and a bounded shell loop. The standard root uses the runner daemon. The privileged root uses its own daemon. Inspect the daemon data root and inode results, the root identity before and after all three access paths, and the worker ID, PID, start time and progress during each activation. Missing separate containerd backing on an overlayfs daemon remains unknown. The worker finishes between owners during rollback. The fixture requires one terminal edit and both queued receipts to survive. Telegram, memory pressure, staging and queue launch responses remain simulated.

The handover fixture holds a private execution-store lock until the installed launcher retries with a second candidate file. In Docker a second task stays behind its start gate. The manager writes a stop request before activation. The new controller loads the held task from a separate session store and runs the production stop watcher. Rollback checks the stored stop and requires zero additional deliveries. Both owners check the stopped container for unexpected task output.

Run `node experiments/issue-4452-launch.mjs` for the local shell and SQLite controls. The packaged mount job supplies `--daemon` inside the disposable root and uses its local Node image. The shell replaces sleep with a no-op to exhaust all gate iterations without a five-minute wait. After observing exit 124 the job attempts an actual Git configuration copy. The database test holds an exclusive writer, rejects duplicate fork ownership and runs one child in the mounted fork. It merges a concurrent parent change, checks integrity, and requires a repeated merge to do nothing. This reproduces the failure order without estimating the original copy delay.

On 8f77794c4, the nested daemon refused the read-only disk probe when runc could not delegate a memory controller. The probe now retries only that specific Docker exit 125 with a 32 MiB process data limit. On 91dd9fae0 the runtime exhausted that allowance while installing its seccomp filter. The probe shell now lowers the limit immediately before executing df. It retains the process count bound, unprivileged user, private network and read-only mount. Other failures still yield unknown space. Run `node --test tests/docker-disk-space-diagnostics-3469.test.mjs` to exercise both paths.

The rehearsal probes memory delegation with the existing mounted-runtime helper. Where available the task goes through the full isolation runner with a verified 128 MiB limit. On a daemon with the known cgroup refusal the fixture logs that limitation and uses start-command directly with a bounded synthetic shell and the same start gate. This verifies handover and cancellation only. It cannot verify solver admission on that daemon. Production tasks still require their configured limits.
