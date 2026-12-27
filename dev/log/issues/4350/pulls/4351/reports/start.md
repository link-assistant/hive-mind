With start-command 1.0.2 installed by Bun 1.4.5, `--cleanup-dry-run` proposes marking five detached Docker records stale when only one container has exited. The same package misses the cgroup OOM evidence in the task list. See the [cleanup assertion](https://github.com/link-assistant/hive-mind/actions/runs/50189397633/job/154784051279) and [list assertion](https://github.com/link-assistant/hive-mind/actions/runs/50189390590/job/154783298222).

Reproduce on Linux from link-assistant/hive-mind at 9bbe28355 with Node and Bun installed. This uses a temporary execution store and a fake Docker executable.

```bash
fixture=$(mktemp -d)
(cd "$fixture" && bun add --backend=copyfile --exact --ignore-scripts start-command@1.0.2)
pkg=$fixture/node_modules/start-command
node experiments/issue-4289/start-command-terminal-evidence.mjs "$pkg"
bun experiments/issue-4271/start-command-list.mjs "$pkg"
```

As a workaround, avoid cleanup while containers may be live. Applying `bash src/hive-manager/task/apply-start-command-fixes.sh "$pkg"` in the same disposable fixture makes both probes pass. The [backport](https://github.com/link-assistant/hive-mind/blob/9bbe28355/src/hive-manager/task/start-command-1.0.0.patch) has implementation details. Inspect detached Docker sessions by name or container ID before PID-based cleanup, preserve paused and unknown states when the daemon is unavailable, and use attributed cgroup kills when enriching the current and historical exit evidence. Preserve stop and daemon-restart evidence.
