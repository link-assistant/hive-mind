#!/usr/bin/env bash
# Probe before extracting a large base, even if the final diff is tiny.
# Match the isolation pull floor (#1914). Recheck after swap and before
# each image because the previous export can consume the same store.
set -euo pipefail

fail_space() { printf 'Build storage check failed. %s\n' "$1" >&2; exit 1; }
layers=${DOCKER_BUILD_LAYER_GIB:-30}
transient=${DOCKER_BUILD_TRANSIENT_GIB:-10}
for size in "$layers" "$transient"; do
  [[ $size =~ ^[1-9][0-9]{0,5}$ ]] || fail_space 'Set positive whole GiB estimates for layers and temporary extraction.'
done
printf 'Build budget %s GiB layers plus %s GiB transient extraction and export. Final image growth is separate.\n' "$layers" "$transient"

check_available() {
  local label=$1 required=$2 available
  available=$(awk 'NR == 2 && $4 ~ /^[0-9]+$/ {print $4}' <<<"$3")
  [[ $available =~ ^[0-9]{1,15}$ ]] || fail_space "$label free space unknown. Verify this filesystem before building."
  printf '%s free %s KiB, required %s GiB\n' "$label" "$available" "$required"
  (( 10#$available >= required * 1024 * 1024 )) || fail_space "$label has insufficient space. Verify extraction and export headroom or select a larger store."
}
workspace=$(df -Pk "${1:-.}") || fail_space 'Host workspace free space unknown.'
check_available host "$transient" "$workspace"
info=$(docker info --format '{{.DockerRootDir}} {{.Driver}}') || fail_space 'Docker storage lookup unavailable.'
read -r root driver extra <<<"$info"
[[ $root =~ ^(/[a-zA-Z0-9_.-]+)+$ && /$root/ != */../* && /$root/ != */./* && -n $driver && -z $extra ]] || fail_space 'Unsupported Docker data root or storage driver.'
endpoint=${DOCKER_HOST:-}
if [[ -z $endpoint || -n ${DOCKER_CONTEXT:-} ]]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}') || fail_space 'Docker context unavailable.'
fi

check_store() {
  local label=$1 store=$2 sample
  if [[ $endpoint == unix:///var/run/docker.sock && $OSTYPE == linux* && ! -e /.dockerenv && ! -e /run/.containerenv && -d $store ]]; then
    sample=$(df -Pk "$store") || fail_space "$label free space unknown."
  else
    # Never pull to measure free space. Use the daemon's filesystem even
    # when the CLI is on a Mac, inside a worker or using a remote daemon.
    local probe=${DOCKER_BUILD_DF_IMAGE:-node:24-bookworm}
    [[ $probe != -* ]] || fail_space 'Invalid Docker disk probe image.'
    sample=$(docker run --rm --pull=never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 16 --memory 32m \
      --mount "type=bind,src=$store,dst=/disk,readonly,bind-recursive=disabled" --entrypoint df "$probe" -Pk /disk) ||
      fail_space "$label free space unknown. Set DOCKER_BUILD_DF_IMAGE to a trusted cached image with df on the selected daemon."
  fi
  check_available "$label" "$((layers + transient))" "$sample"
}
check_store Docker "$root"
if [[ $driver == overlayfs && $root != /var/lib/containerd ]]; then
  check_store containerd /var/lib/containerd
fi
