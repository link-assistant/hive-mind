# Host restart during two Docker tasks

## Reconstruction and checks

On October 9 at 12:11:39 UTC host memory pressure killed dockerd. Docker restarted and stopped four tasks together at 12:11:55. The tasks had survived earlier rustc or clippy kills. A lifetime OOM flag alone cannot identify the process that died at the end. [The upstream report](https://github.com/link-foundation/start/issues/194) covers the launcher. Its current exit evidence uses a Docker service journal or simultaneous container finishes. Hive Mind now honors that evidence in task grouping, recovery budgets and completion messages.

On October 18 the [archived controller and host records](https://gist.github.com/konard/0fbe16f870b715d6145809ee0dd95665) show a separate failure. The following extracts omit identifiers and unrelated host traffic.

| UTC          | Evidence                                                          |
| ------------ | ----------------------------------------------------------------- |
| 13:16:23     | Kernel cgroup log, lines 34–35, names blender in docker-bc55b838. |
| 13:16:43     | Bot first observed the earlier OOM. The task continued.           |
| 14:50:29     | End of the boot transition journal without a shutdown record.     |
| 15:01:03.759 | Both launcher records show the same end time, exit 255.           |

The controller saves a running heartbeat and kernel boot ID. On restore it compares each outstanding Docker task with the current boot, falling back to uptime. It reads the previous boot journal once if available. Only a matching boot ending without shutdown markers is reported as a hard reset. Otherwise the notice says the host rebooted. It identifies how many tasks returned to monitoring. Each recovery still has to succeed individually. Evidence of an earlier victim requires the same verified container ID, boot and time interval. Old resource samples and an unrelated first OOM time no longer describe the interruption.

Run `node --test tests/issue-3533-host-interruption.test.mjs`. Its original three failures reproduced memory attribution and forced-kill labels. Replay covers two active tasks, one completed receipt, an earlier child OOM, clean shutdown, missing journal, uptime, unchanged boot, unrelated earlier exit and operator stop. Live host restart and journal permissions need a deployment.

For standalone Linux Docker engines consider merging `"live-restore": true` into the existing daemon configuration. Follow the [manager manual](../../deployment/hive-manager-manual.md) for backup, reload and verification. [Docker documents](https://docs.docker.com/engine/daemon/live-restore/) daemon upgrade and configuration restrictions. This cannot preserve containers through host power loss.
