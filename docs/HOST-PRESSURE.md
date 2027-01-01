# Host capacity and interrupted work

Track acceptance in [PR 4469](https://github.com/link-assistant/hive-mind/pull/4469). This is a candidate runbook. A pause keeps working memory resident. It cannot prevent unrelated writes, keep remote credentials alive or preserve a running process across VM shutdown.

## Establish coverage

Use the host running the daemon. Check its storage for the VM image, engine logs, state, database, temporary directory, checkouts, volumes, bind sources and quota limits. A VM free-space figure alone cannot establish physical headroom. The local native probes and existing `hive-manager host-metrics FILE --once` snapshot interface remain available. For an unmapped host, provision the following service separately under an unprivileged login with Node and Hive Mind installed. It needs no Docker access. Use a systemd user session on Linux or a logged-in launchd GUI domain on macOS. Without a login session or host access report the missing service as degraded.

On the host use a private `~/.config/hive-mind-metrics` directory and this minimal `server.json` for loopback testing. Replace the example paths with **existing host paths**. Home, system and temporary storage are included by default. Add up to sixteen named paths. Avoid credentials or personal identifiers in names.

```json
{
  "host": "node-a",
  "address": "127.0.0.1",
  "peer": "127.0.0.1",
  "port": 9468,
  "minutes": 10,
  "gpu": false,
  "paths": { "image": "/srv/docker", "logs": "/var/log", "database": "/srv/state" }
}
```

Create a separate client directory readable only by the root **bot account**. Example `client.json` for the same network namespace follows.

```json
{ "host": "node-a", "address": "127.0.0.1", "port": 9468 }
```

For a dedicated pool, add a role such as `"mount.cache": "/srv/cache"` to the server's `paths`. In `client.json` you can then declare `"mounts": {"mount.cache": ["/srv/cache", "volume:cache-data"]}`. List **every** daemon-side source that can write to the pool, using canonical absolute bind paths or exact named volumes. Include path translations and aliases, especially with Desktop. Omit this option if the list cannot be verified. These paths stay on the client. The measurement service receives no Docker access.

Only pools with every role explicitly mapped under `mount.` can exclude nonwriters. Writable child and parent paths count, as do shared volumes. Read-only mounts and sibling paths do not. This identifies possible writers without assigning the entire pool's growth to individual workers. A pool shared with system storage keeps its broader protection. Incomplete identity, invalid mappings or a failed bounded Docker inspection block admissions and retain emergency coverage. The limit is 16 roles with 32 sources each and 128 containers per inspection.

Provide `ca.crt`, `server.crt` and `client.crt` at each end. Install only the corresponding private key (`server.key` or `client.key`, owner only, mode 0600) and keep the CA key offline. Use a dedicated issuer, distinct leaves and an IP SAN covering the server address. TLS 1.3 validates both chains and pins the other leaf. Coordinate renewal at both ends. Never put client material in a task mount, agent environment or image.

For a bridge, Desktop or a separate daemon host, loopback inside the root points at the root itself. Use a routable private host IPv4 address and set peer to the exact root source address seen at that listener. Restrict the host firewall to that dedicated route. A shared NAT address alone cannot identify a bot. Deny task networks, require mTLS and withhold keys from tasks. If that isolation cannot be established, leave the listener disabled. Install client material using the deployment's private secret mechanism and set `HIVE_MIND_METRICS_CLIENT` to that directory inside the bot. Set `HIVE_MIND_PRESSURE_REQUIRED=1` to require physical evidence with the legacy writer. A configured remote client always requires fresh evidence. In a monitored container, missing host coverage blocks admission and recovery. Local disk alarms and emergency pauses stay active even when physical measurements or RAM probes fail.

The Linux image gates run `experiments/issue-4468-bridge.mjs` against the standard and DinD roots. Each installed manager reads host RAM and filesystem counters over the outer Docker bridge, using a disposable client bundle sent over stdin. A sibling with the same test key must be denied. The gate also checks a wrong host, a stale server pin, an outage and fresh history after restart. This covers a native Linux bridge. Check the actual route and peer separately on Desktop and remote deployments.

Run the first three commands on the actual host, optionally using the global `--host SSH_ALIAS` before `host-metrics`. Probe from the running root and compare host identity, counters and device roles with independent host readings. Test a reconnect and a denied request from an untrusted network before accepting a deployment.

```sh
hive-manager host-metrics install
hive-manager host-metrics start
hive-manager host-metrics status
hive-manager deploy host-metrics probe
hive-manager deploy host-metrics diagnostics
hive-manager deploy pressure status
```

Use `restart` after rotating configuration. Keep versioned installation paths. `upgrade` replaces the service definition, saving a changed definition for `rollback`. Rollback restores the definition, so retain the earlier executable and config separately. `stop` disables the service. `remove` also removes the definition and previous definition. It leaves keys and configuration under operator control. Verify the alternate host source before removal.

## Measurement contract

GET /v1/current returns a JSON object. GET /v1/history returns the oldest through newest objects in the same in-memory ring. No query, body or path selection is accepted. Counters are numbers. The following is an abbreviated response.

```json
{
  "version": 1,
  "scope": "host",
  "host": "node-a",
  "sequence": 20,
  "interval": 5000,
  "timestamp": 1800000000000,
  "monotonic": 95004,
  "volumes": [{ "id": "1", "roles": ["image", "logs"], "totalBytes": 460000000000, "usedBytes": 440000000000, "availableBytes": 16000000000, "files": 100000, "freeFiles": 16000 }],
  "gaps": ["gpu"]
}
```

- Sequence restarts with the process. Interval and monotonic offset use milliseconds. Subtract timestamp (Unix milliseconds) from receipt time for age. Reject future or older-than-15-second samples. Five to ten minutes of samples fit in 60–120 slots.
- Per-device storage uses available bytes and optional inode counts. Roles sharing a device retain the tighter reading. `disk` summarizes the least available volume. Independent quotas and shared APFS pools may need separate operator checks.
- CPU includes count, usage ratio and available load averages. Memory includes total, used and available bytes. Swap uses total and available bytes. Pressure is the Linux PSI some average over ten seconds in percent. Linux block I/O and network rows carry per-device byte counters and, after two consistent readings, bytes per second. Network errors and drops are cumulative. Do not add partition and parent counters. Optional NVIDIA readings give index, utilization percent and memory bytes.
- Gaps or missing fields mean unavailable or unsupported. A valid zero is a reading. Darwin uses sysctl swap bytes and memory pressure levels (1 normal, 2 warning, 4 critical), netstat link counters and iostat combined transfer bytes. Unsupported or unrecognized counters including Linux PSI on macOS are reported as gaps. No metric request runs a user-supplied command. The optional GPU probe uses a fixed executable and fixed fields.
- Each sample is capped at 32,000 bytes, history at 120 entries and response input at 4 MiB. The service allows eight connections, 2 KiB headers and three-second socket and handshake limits. Budget for 128 MiB RSS, below 1% of a core idle and up to two cores during a short loopback burst including the test client. These are targets. With Node 26.15.1 on Linux, `node --max-old-space-size=64 experiments/issue-4468-metrics.mjs` measured 0.061% CPU over 25 s and 66,516 KiB peak RSS. Forty sequential current/history queries took 75 ms at 115% CPU and 71,508 KiB peak. Six samples took 25,468 bytes, latest 4,486. This short exercise excludes production network overhead.

## Scheduling and control

The bot samples about every five seconds. Set environment variables with prefix `HIVE_MIND_PRESSURE_`. GB means 1,000,000,000 bytes. Defaults follow.

| Suffix       | Default    | Interpretation                                                                                                 |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------- |
| MODE         | predictive | Use emergency for emergency pauses only. Admission checks remain active.                                       |
| EMERGENCY_GB | 5          | Pause affected managed work below the floor or on an imminent breach. Also protect critically low free inodes. |
| WARN_GB      | 10         | Forecast to this point. At or below it, estimate time to the emergency floor.                                  |
| RESUME_GB    | 20         | Automatic disk recovery requires strictly more space and 30 seconds of stable evidence.                        |
| MINUTES      | 10         | Forecast horizon, from 1 through 60.                                                                           |
| START_GB     | 3          | Minimum forecast allowance for a new start. SQLite also checks four database generations plus 16 MiB.          |
| RAM_GB       | 1          | Base reserve. Warn at 1.5 times this amount and require twice the base for automatic unpause.                  |
| START_RAM_GB | 0.5        | Additional memory headroom for startup.                                                                        |

For automatic recovery the forecast must stay strictly above the exit reserve **after** startup and projected growth on every measured disk and memory scope. With default settings and a flat trend, a 3 GB start needs more than 23 GB free on disk and a 0.5 GB start needs more than 2.5 GB free in RAM. With unknown growth, reserve another half of the startup budget on each affected pool. A retained layer already occupies space and only breaks scheduling ties. Measurements expire after ten minutes.

Emergency actions run before predictive ones. Across simultaneous forecasts the planner checks whether fewer shared writers can protect all the threatened resources. It tests up to 4,096 combinations per sample. If that limit is reached, it reports the limit and falls back to the fastest sufficient contributors for each resource. It acts on one predictive choice before measuring again. Unknown action outcomes in cooldown never count as pressure relief.

Time in minutes equals free bytes above the next threshold divided by net bytes lost per minute. For 16 GB free and 0.83 GB/min loss, the estimate is 7.23 minutes to 10 GB. The 0.80 GB/min writer goes first. Resample before deciding about the 0.03 GB/min writer. Net change already includes external demand. Task growth informs ranking only. A frozen worker can retain RAM, locks and open transactions. If the forecast still threatens the reserve, investigate other consumers immediately. Never prune, force a restart or delete work to restore capacity.

Use `/limits --detailed` or `hive-manager pressure status` for the forecast. `pressure inspect` reads saved decisions, live owners, the 128-event journal and SQLite backlog. `pressure plan` and `pressure dry-run` measure again without publishing or applying anything. `pressure verify` exits nonzero for stale readings, missing probes, changed identities, unconfirmed actions or conflicting receipts. Read `discrepancies` and check `tasks status EXECUTION` before intervening.

Use `pressure hold` to block allocations and recovery globally. Emergency protection continues. `pressure hold EXECUTION` excludes one execution from recovery. Each form of `pressure release` clears only the corresponding hold. Use `tasks pause EXECUTION` to pause manually and `tasks unpause EXECUTION` to continue the verified process. A capacity pause requires the selected execution. Use `tasks stop EXECUTION` to cancel and confirm delivery before any explicit Telegram `/resume`. Add `deploy` before the subcommand for the root container, or `--host SSH_ALIAS deploy` for a remote root. Check local capacity warnings even when Telegram is down.

Before upgrading from 2.63.3, drain intake and preserve the bot state, launcher store and mirrors, configuration, logs, workspaces, Docker layers and SQLite histories with their WALs. Run `tasks resume EXECUTION --dry-run` to check identity separately from capacity. A missing historical ID requires a unique matching launcher record, labels, attempted start, exit and workspace evidence. Applying the same command without `--dry-run` pins the generation under `manager-resume/bindings` before dispatch. If evidence conflicts, keep the hold, inspect `tasks status EXECUTION` and `tasks repair-records` in preview mode, and reconcile the original attempt before retrying. Never delete a claim to force a retry. For rollback, quiesce both writers, preserve the new state separately and restore the previous binary with its matching state in isolation. Reconcile post-backup stops, successful deliveries and running generations before re-enabling polling. An older serializer can omit newer fields.

## Recover without replay

1. Hold admissions. Verify Docker and Desktop health independently. If the VM is down, preserve offline metadata with separate authorization. Never mount a live VM disk. Record boot and outage times. Distinguish prior terminal tasks, stop intent, holds, live workers and interrupted workers. Exit 255 alone proves nothing.
2. If startup fails, use `hive-manager audit-config` as the bot user. For an owned empty Gemini file use `audit-config empty-gemini inspect config`, then `save config` under the same prefix and retain the returned backup ID. Run the full audit again. The other supported selector is `antigravity-cli`. For rollback use `audit-config empty-gemini restore config BACKUP_UUID` only when the original path is absent. Diagnose malformed, linked or inaccessible inputs separately.
3. Use `tasks list`, `tasks status EXECUTION` and `tasks report`. Match UUID, full container ID, start time, checkout, branch, staged, unstaged, untracked and unpushed changes, SQLite and WAL, original thread and remote effects. Back up an eligible stopped container with `tasks backup-container CONTAINER --execution UUID --output NEW_DIRECTORY`. Check capacity first. Preserve credentials separately. Verify the backup and restore on an isolated copy before authorizing changes.
4. Inspect `tasks recover-queue --session SESSION` for a pre-launch interruption. Only a matching saved pre-dispatch reservation can use `--apply` on restoration. An old starting record without that evidence requires independent execution, Docker and provider checks. Never replay unknown work. Check the original Telegram message receipt.
5. Check `pressure plan`. Release the global hold when safe. Reattach running workers. For authorized manual continuation use `tasks resume EXECUTION -- solve TARGET ORIGINAL_OPTIONS --working-directory EXISTING_CHECKOUT --resume ORIGINAL_THREAD` with verified arguments. Inspect wrapper checkpoints and any already posted comments, PR, summary or merge separately. Never start a stopped container by hand. A timeout can hide success. Reinspect the generation and launcher attempt before retrying. The optional `--supervised` before the separator bypasses the recovery barrier's stable window and extra recovery floor only. It cannot bypass a hold, stale sample or blocked admission plan.
6. Require fresh thread activity, check for dropped history and verify the original chat, topic, message and terminal edit. Confirm parent coordination separately. Check renewed credentials, network connections, CI, locks and checkout integrity before advancing one worker. Hold again on a burst or ambiguity.
7. Inspect `sqlite-reconcile --dry-run --all` or supply session names. Review the reported logical bytes, age, cause and retry time. `sqlite-reconcile --apply SESSION` performs a bounded pass, as does `--apply --all --limit 8`. Compare before, after, shared rows and the private settlement receipt. Keep their originals including WAL, mappings and baseline out of cache cleanup. Never treat absence or an exit code as proof of a merge. An unlimited selection processes the initial snapshot in batches of eight. Apply exits nonzero for any unverified selection, including skipped, quarantined and missing pairs. Match each verified removal to its generation receipt.

### Recovery identity and progress

For a Telegram task use the execution UUID. The manager resolves a saved session name before checking recovery order. It checks the saved Docker name and full ID and reads pending stop requests both before claiming a generation and after probing it again. Treat a missing Docker match, a replacement, conflicting identity or a pending control as a blocker. Use `tasks status EXECUTION` to reconcile the original attempt. A missing container is insufficient evidence for a fresh launch. A confirmed screen or tmux execution can use its own backend. For deliberate continuation after a user stop, use the existing explicit Telegram `/resume` flow once delivery is settled.

An automatic unpause retains the same attempt. Check the existing status message and the manager report. A new process, old unpause receipt or log output alone cannot establish that work resumed. Look for activity from the worker after the most recent restart and unpause. A pending stop remains held. When history is missing or the last edit is uncertain, inspect the worker and the original message before another manual intervention. Leave the retained state and generation claim in place.

### Retained Telegram tasks

For a managed `/task` or `/split`, retain the original Docker execution and private task home. The task writes an atomic checkpoint under `~/.hive-mind/tasks` before provider requests and after each confirmed result. The limit is 2 MiB per checkpoint. Treat interrupted plans and answers as private. Successful completion replaces them with a completion record. Only the checkpoint ID, execution ID and phase are needed for recovery.

A ready checkpoint permits continuation with the original arguments. Recovery checks the parent, batch, each attempted child and the final comment. If a provider request is pending, a child is missing, the batch has changed or the final comment is unconfirmed, inspect the original provider history, parent issue, child links and comments before any retry. Preserve the pending marker and checkpoint. A new request or a different container cannot safely resume those operations.
