#!/bin/bash
# Local Docker exec stand-in to test the handover protocol without a daemon.
set -euo pipefail
if [[ $# == 0 ]]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  ln -s "$(realpath "$0")" "$work/docker"
  ln -s "$PWD/src/hive-manager/cli.sh" "$work/hive-manager"
  PATH="$work:$PATH" HIVE_HANDOVER_CONTAINER=$(printf '%064d' 0) node --test experiments/issue-4452-container.mjs
  exit
fi
[[ $1 == exec ]] || exit 15
shift
if [[ $1 == --user && $2 == box ]]; then shift 2; fi
if [[ $1 == -i ]]; then shift; fi
[[ $1 == 0000000000000000000000000000000000000000000000000000000000000000 ]] || exit 16
shift
export HIVE_MIND_STATE_DIR="/tmp/hive-switch-local-$UID"
if [[ $1 == node && $2 == /tmp/replay/experiments/probe.mjs ]]; then
  shift 2
  exec node experiments/issue-4452-handover.mjs "$@"
fi
[[ "$1 $2" == "hive-manager in-place" ]] || exit 17
exec "$@"
