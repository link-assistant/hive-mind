#!/usr/bin/env bash
# Wait until every workflow run for a commit on the PR branch has completed (bounded).
sha="$1"; limit="${2:-3300}"; start=$(date +%s)
while :; do
  out=$(gh run list --repo link-assistant/hive-mind --branch issue-4221-a621ec4ca33f --commit "$sha" --json databaseId,workflowName,status,conclusion --jq '.[] | [.databaseId,.workflowName,.status,.conclusion]|@tsv')
  if [ -n "$out" ] && ! grep -qvE $'\tcompleted\t' <<<"$out"; then echo "$out"; exit 0; fi
  if [ $(( $(date +%s) - start )) -gt "$limit" ]; then echo "TIMEOUT"; echo "$out"; exit 1; fi
  sleep 60
done
