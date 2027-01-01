#!/usr/bin/env bash
# Exercise the installed launcher and controller on one disposable image.
# The daemon variant uses the isolated mount test fixture and its local image.
set -euo pipefail
if [[ ${1:-} == --daemon ]]; then
  container=${2:?Expected the mount fixture ID}
  [[ $container =~ ^[a-f0-9]{64}$ ]]
  export HIVE_HANDOVER_BACKEND=docker
else
  unset HIVE_HANDOVER_BACKEND
  image=${1:?Expected an image built from the candidate}
  container=$(docker run -d --network none --user box --env HIVE_MIND_STATE_DIR=/tmp/hive-switch-client --entrypoint sleep \
    -v "$PWD/experiments/issue-4452-handover.mjs:/probe.mjs:ro" "$image" 300)
  if [[ ! $container =~ ^[a-f0-9]{64}$ ]]; then
    echo 'Cannot identify launched handover container. Check the Docker runner for an orphan.' >&2
    exit 1
  fi
  trap 'docker rm -f "$container" >/dev/null' EXIT
fi
root_identity() {
  docker inspect --format '{{.Id}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}}' "$container"
}
before=$(root_identity)
if [[ ! $before =~ ^"$container"\ [1-9][0-9]*\ [1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z\ [0-9]+$ ]]; then
  echo 'Could not verify a running handover root before replay.' >&2
  exit 1
fi
printf 'Handover root, PID 1 host PID, start and restarts %s\n' "$before"
docker exec "$container" bash -ec '
  work=/tmp/replay
  mkdir -m 700 "$work"
  mkdir "$work/experiments"
  cp /probe.mjs "$work/experiments/probe.mjs"
  ln -s "$(hive-source)" "$work/src"
'
if [[ -x /usr/sbin/sshd && $EUID != 0 ]]; then
  export HIVE_MIND_TEST_SSHD=/usr/sbin/sshd
else
  echo 'OpenSSH pipe rehearsal needs an unprivileged runner with sshd installed.'
fi
HIVE_HANDOVER_CONTAINER="$container" node --test experiments/issue-4452-container.mjs
if [[ ${1:-} == --daemon ]]; then
  node experiments/issue-4468-bridge.mjs "$container"
  docker exec -i "$container" sh -ec '
    cat >/tmp/replay/experiments/settlement.mjs
    ulimit -c 0
    ulimit -s 8192
    node --expose-gc --max-old-space-size=64 /tmp/replay/experiments/settlement.mjs 200 --errors --reuse
  ' <experiments/issue-4468-settlement.mjs
  docker exec -i "$container" sh -ec '
    cat >/tmp/replay/experiments/launch.mjs
    node /tmp/replay/experiments/launch.mjs --daemon
  ' <experiments/issue-4452-launch.mjs
fi
after=$(root_identity)
if [[ $before != "$after" ]]; then
  echo 'Handover root changed or could not be verified after replay.' >&2
  exit 1
fi
printf 'Unchanged root after rollback %s\n' "$after"
