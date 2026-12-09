---
'@link-assistant/hive-mind': minor
---

OOM-killed runs, recovery, `/stop` and `hive-manager` reporting are now accurate (issue #4261).

- After a signal kill, the failure reason names the signal instead of quoting the assistant's last sentence. This applies to Claude, OpenCode, Qwen and Gemini.
- The kill diagnosis prefers container OOM evidence over a V8 heap abort quoted in tool output, and reports the phase the run was in.
- In-place resume no longer announces `docker start` when start-command will take a snapshot.
- A failed placeholder pull request stays a draft (#3434).
- Recovery continues the dead session's pull request instead of opening a duplicate (#4219). The monitor and Telegram follow the pull request actually used.
- `/stop` is finalized as soon as the container exits, is never recovered, edits Telegram before the log upload, uploads the log in a child process, and describes SIGTERM/SIGKILL and any earlier OOM accurately. It also warns when the auto-commit was cut off.
- `hive-manager tasks report` counts stops separately, emits valid `--collect` JSON and recognizes Claude, agent and container OOMs.
- `hive-manager tasks cleanup` handles PID namespaces and Docker permission errors, and adds `--discard-retained`.
- `hive-cleanup` reports the failed containers it kept and writes its log to `~/.hive-mind/logs`.
