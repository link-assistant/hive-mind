#!/usr/bin/env bash
# No keys, inference or real history. Run with the stock Codex CLI.
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
id=01934567-aaaa-7000-8000-0123456789ab
dir=$root/sessions/2026/12/18
mkdir -p "$dir"
cat > "$dir/rollout-2026-12-18T00-00-00-$id.jsonl" <<JSON
{"ordinal":0,"timestamp":"2026-12-18T00:00:00.000Z","type":"session_meta","payload":{"id":"$id","timestamp":"2026-12-18T00:00:00.000Z","cwd":"/tmp","originator":"codex_cli_rs","cli_version":"0.179.0","history_mode":"paginated","source":"cli","model_provider":"openai"}}
{"ordinal":1,"timestamp":"2026-12-18T00:00:01.000Z","type":"event_msg","payload":{"type":"user_message","message":"fixture","images":[]}}
JSON
printf 'invalid thread database' > "$root/thread_history_1.sqlite"
resume() {
  { printf '%s\n' '{"id":0,"method":"initialize","params":{"clientInfo":{"name":"hive_test","version":"1"}}}' '{"method":"initialized"}' '{"method":"thread/resume","id":1,"params":{"threadId":"'$id'"}}'
    sleep 2
  } | env -i HOME="$root" CODEX_HOME="$root" PATH="$PATH" CODEX_SQLITE_HOME="$root" OPENAI_BASE_URL=http://127.0.0.1:1/v1 "${CODEX_BIN:-codex}" app-server 2>"$root/stderr" | jq -c 'select(.id==1) | .error // {historyMode:.result.thread.historyMode, preview:.result.thread.preview}' | sed "s|$root|<fixture>|g"
}
resume
mv "$root/thread_history_1.sqlite" "$root/invalid"
resume
