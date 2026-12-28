#!/usr/bin/env bash
# Exercise the installed launcher and controller on one disposable image.
# No credentials, external network, Docker socket or production volumes.
set -euo pipefail
image=${1:?Expected an image built from the candidate}
container=$(docker run -d --network none --user box --entrypoint sleep \
  -v "$PWD/experiments/issue-4452-handover.mjs:/probe.mjs:ro" "$image" 300)
trap 'docker rm -f "$container" >/dev/null' EXIT
root_identity() {
  docker inspect --format '{{.Id}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}}' "$container"
}
before=$(root_identity)
printf 'Handover root, PID 1 host PID, start and restarts %s\n' "$before"
docker exec "$container" bash -ec '
  work=$(mktemp -d)
  mkdir "$work/experiments"
  cp /probe.mjs "$work/experiments/probe.mjs"
  ln -s "$(hive-source)" "$work/src"
  node "$work/experiments/probe.mjs" screen
  if command -v tmux >/dev/null; then
    node "$work/experiments/probe.mjs" tmux
  else
    echo "tmux unavailable in this image. Its handover remains unverified."
  fi
'
after=$(root_identity)
test "$before" = "$after"
printf 'Unchanged root after rollback %s\n' "$after"
