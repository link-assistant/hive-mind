#!/usr/bin/env bash
# Usage: ./docker-solve.sh [--build] [solve arguments]
set -euo pipefail

if ! command -v docker >/dev/null; then
  echo "Docker is not installed or not in PATH" >&2
  exit 1
fi
docker info >/dev/null
mkdir -p ./output
root=$(cd -- "$(dirname -- "$0")" && pwd)
if [[ ${1:-} == --build ]]; then
  shift
  image=
else
  image=$(docker images -q hive-mind-solver:latest)
fi
if [[ -z "$image" ]]; then
  bash "$root/scripts/docker-build-space.sh" "$root"
  docker build -t hive-mind-solver "$root"
fi

# Avoid creating empty root-owned credential directories on the host.
mounts=()
mount_config() {
  if [[ -d "$1" ]]; then mounts+=(-v "$1:/home/box/.persisted-configs/$2:ro"); fi
}
mount_config "$HOME/.config/gh" gh
mount_config "$HOME/.local/share/claude-profiles" claude
mount_config "$HOME/.config/claude-code" claude-code
terminal=(-i)
if [[ -t 0 && -t 1 ]]; then terminal+=(-t); fi

echo "Starting solve in Docker"
docker run --rm "${terminal[@]}" "${mounts[@]}" \
  -v "$root/docker-restore-auth.sh:/tmp/docker-restore-auth.sh:ro" \
  -v "$root/scripts/copy-auth-config.sh:/tmp/scripts/copy-auth-config.sh:ro" \
  -v "$PWD/output:/home/box/output" \
  -e GITHUB_TOKEN -e CLAUDE_API_KEY \
  hive-mind-solver \
  bash -c 'bash /tmp/docker-restore-auth.sh --once && exec solve "$@"' docker-solve "$@"
echo "Docker execution completed. Check ./output/ for generated files."
