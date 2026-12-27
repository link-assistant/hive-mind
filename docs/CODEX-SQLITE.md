# Codex SQLite storage and recovery

Hive Mind runs the stock Codex CLI. Persist the whole `~/.codex` volume in the root container, including the hidden directories. Keep the volume private. A fork can contain earlier sessions, logs and other sensitive application data.

## Choosing storage

| Root process setting                         | Effect                                                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HIVE_MIND_CODEX_SQLITE_MODE=fork` (default) | Each direct or routed task sees a private set of writable databases. Local and screen solves use a fork for the lifetime of the Codex scope.                            |
| `HIVE_MIND_CODEX_SQLITE_MODE=shared`         | Restores the previous live shared database layout. Use only with reliable SQLite locking and one writer at a time. This mode can expose every task to one damaged file. |
| `HIVE_MIND_CODEX_SQLITE_DEBUG=1`             | Write file names, main and sidecar sizes, validation results, snapshots and merge progress to the operator log. Off by default. No row contents are logged.             |

The operator and Router sidecar use `~/.codex/.hive-mind-sqlite`. The parent takes a SQLite online backup of each versioned database, including committed WAL data. It keeps `~/.codex/.hive-mind-sqlite-forks/<session>/base` and gives the task a writable `work` copy. Inside Docker the copy occupies the usual `CODEX_SQLITE_HOME` path. Only the work directory is mounted there. Credential handling, audit output, rollout files and writer locks keep their previous mounts. Reserve space for two copies per active or retained task plus temporary merge space. Copy-on-write filesystems may share unchanged pages.

Docker completion merges the fork before recovery. Local disposal does the same. A kept container retains its mount and baseline for the next resume. The parent serializes maintenance with `flock`, then merges changes in a transaction per database. A task sees the state at launch plus its own changes. Another task's live SQLite edits become available to **new** forks after that task finishes.

The parent checks Docker and the running resume chain before merging. A failed launch uses non-forced removal. An unobserved launch waits for confirmed removal. The monitor records deferred cleanup in `.await-removal` and checks again after restart. A stopped, retained task keeps its writable mount. Removal merges any later writes. An unchanged copy without pending journal data requires no host write.

Each database must match the host and baseline schema, version and migration checksums. The merge preserves independent field edits, chooses the longer history prefix, allocates free ordering slots and lets host triggers update counters. Private ID maps in `base` keep child references consistent across resumes. Keep these files with the fork. An incompatible schema, ambiguous ID graph or failed foreign key check leaves the fork for repair. Transactions cover one database at a time.

## Recovering history

At launch Hive Mind checks versioned thread history headers and runs SQLite `quick_check`. An empty file, orphaned sidecars, an invalid header, SQLite 26 or SQLite 11 causes quarantine with a warning. A lock, permission or I/O error stops preparation. Resolve the storage problem before retrying. Never delete a WAL from a live database.

1. For manual recovery, stop tasks, standalone Codex, the Router and any other writers. Back up the entire Codex volume including `sessions`, `archived_sessions`, SQLite sidecars, quarantines and retained forks. Use the root container's normal application user and home.
2. Run the following in the root container. The check reports damage without moving the database. From a checkout use `src/codex-state/forks.mjs` instead.

```bash
maintenance="$(dirname "$(readlink -f "$(command -v hive)")")/codex-state/forks.mjs"
node "$maintenance" check
```

3. Choose one recovery path.

   - **Rebuild from rollouts.** Run `node "$maintenance" repair`. Hive Mind moves damaged history and its `-wal`, `-shm` and `-journal` together to a private `.quarantine-*` directory. Keep that directory. On resume Codex can project available JSONL rollouts again. **History absent from the rollouts may be lost.** Other databases remain in place.
   - **Restore a good backup or an intact fork.** Run `node "$maintenance" restore /absolute/backup/thread_history_1.sqlite` using the matching versioned name. Restore takes a consistent snapshot, checks integrity, foreign keys and core history tables, quarantines any current set, then installs the verified snapshot. Use a trusted source from the same installation. A backup may predate newer work.
   - **Salvage partial data.** When both rollouts and backups are incomplete, use the [SQLite recovery tools](https://www.sqlite.org/recovery.html) on a disposable copy. For example, `sqlite3 copy.sqlite .recover > recovered.sql` extracts candidate SQL. Inspect it offline. Recovery can include deleted records or assign data to the wrong table. Import only reviewed records into a separate compatible database. Validate its contents before using the restore command. Hive Mind never runs recovered SQL automatically.

4. Run `node "$maintenance" check` again and resume the affected thread. Keep the original backup until the recovered conversation is verified.

## Recovering a stopped fork

A failed merge logs the session ID and keeps the fork. Fix the cause, then use `node "$maintenance" merge SESSION_ID` with the original directory name and all writers stopped. This command consumes a successfully merged fork, so back it up first and retire any container that still needs that mount. A surviving quarantine keeps the directory for inspection. Use the same stock Codex schema on both sides. A mismatch or missing work database stops the merge. Preserve both copies and their baseline before investigating an upgrade. Never copy a live main file over a newer host store.

The [incident analysis](../dev/log/issues/4356/pulls/4377/README.md) explains the conflict rules, verification and remaining limits.
