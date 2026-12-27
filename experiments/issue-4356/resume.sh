#!/usr/bin/env bash
# No keys, inference or real history. Run with the stock Codex CLI.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
id=01934567-aaaa-7000-8000-0123456789ab
sqlite=$root/.codex/.hive-mind-sqlite
mkdir -p "$sqlite"
dir=$root/sessions/2026/12/18
mkdir -p "$dir"
cat > "$dir/rollout-2026-12-18T00-00-00-$id.jsonl" <<JSON
{"ordinal":0,"timestamp":"2026-12-18T00:00:00.000Z","type":"session_meta","payload":{"id":"$id","timestamp":"2026-12-18T00:00:00.000Z","cwd":"/tmp","originator":"codex_cli_rs","cli_version":"0.179.0","history_mode":"paginated","source":"cli","model_provider":"openai"}}
{"ordinal":1,"timestamp":"2026-12-18T00:00:01.000Z","type":"event_msg","payload":{"type":"user_message","message":"fixture","images":[]}}
JSON
printf 'invalid thread database' > "$sqlite/thread_history_1.sqlite"
resume() {
  { printf '%s\n' '{"id":0,"method":"initialize","params":{"clientInfo":{"name":"hive_test","version":"1"}}}' '{"method":"initialized"}' '{"method":"thread/resume","id":1,"params":{"threadId":"'$id'"}}'
    sleep 2
  } | env -i HOME="$root" CODEX_HOME="$root" PATH="$PATH" CODEX_SQLITE_HOME="$sqlite" OPENAI_BASE_URL=http://127.0.0.1:1/v1 "${CODEX_BIN:-codex}" app-server 2>"$root/stderr" | jq -ec --arg expected "${1:-healthy}" '
      select(.id==1) | .error // {historyMode:.result.thread.historyMode, preview:.result.thread.preview}
      | if $expected == "corrupt" then select(.code == -32603 and (.message | contains("(code: 26) file is not a database")))
        else select(.historyMode == "paginated" and .preview == "fixture") end' | sed "s|$root|<fixture>|g"
}
resume corrupt
HOME="$root" node src/codex-state/forks.mjs repair
resume
# Reopen the result in two independent task scopes and merge both snapshots.
for task in one two; do
  node --input-type=module -e 'import { prepareTaskDatabases } from "./src/codex-state/forks.mjs"; await prepareTaskDatabases({sqlite:process.argv[1],sessionId:process.argv[2]})' "$sqlite" "$task"
  sqlite="$sqlite-forks/$task/work" resume
  node experiments/issue-4356/stock-writes.mjs "$sqlite-forks/$task/work" "$task"
done
for task in one two; do
  HOME="$root" node src/codex-state/forks.mjs merge "$task"
done
node experiments/issue-4356/stock-writes.mjs "$sqlite"
resume
node experiments/issue-4356/stock-writes.mjs "$sqlite"
