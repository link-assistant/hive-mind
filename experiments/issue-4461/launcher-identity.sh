#!/usr/bin/env bash
# Pass the absolute path to the start-command package. No upload or external account.
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
launcher="$1/src/bin/cli.js"
first=c33ee381-7113-4c12-ad33-82b3409209f0
next=85671f31-4459-422e-8fef-04ee03fd3aa0
agent=54d22ce2-93e7-4052-b2b6-3e59bbcc61cc
cd "$scratch"
launch() {
  env -i TMPDIR="$scratch" HOME="$scratch" PATH="$PATH" bun "$launcher" "$@"
}
launch --session-id "$first" -- 'echo first'
if launch --session-id "$first" -- 'echo duplicate'; then
  echo "Unexpected execution ID reuse" >&2
  exit 1
fi
launch --session-id "$next" --continues "$first" -- 'echo second'
launch --rename "$next" "$agent"
launch --status "$agent" --output-format json >status.json
jq -e --arg first "$first" --arg next "$next" --arg agent "$agent" '
 .uuid == $next and .chain == [$first,$next] and (.aliases | index($agent) != null)' status.json
launch --status "$next" --output-format json | jq -e --arg next "$next" '.uuid == $next'
