#!/usr/bin/env bash
# Run against a local Docker daemon. Only disposable fixture paths are shared.
set -euo pipefail
unset DOCKER_CONTEXT HIVE_MIND_STATE_DIR HIVE_MIND_SHELL_HELPER_PATH
export DOCKER_HOST=unix:///var/run/docker.sock
fixture=$(mktemp -d "${TMPDIR:-/tmp}/manager.XXXXXXXX")
name="hive-local-$(basename "$fixture" | tr '[:upper:]' '[:lower:]')"
image="hive-local-test:$name"
cleanup() {
  docker rm -f "$name" "$name.candidate" >/dev/null 2>&1 || :
  docker image rm "$image" >/dev/null 2>&1 || :
  rm -rf -- "$fixture"
}
trap cleanup EXIT
# Stand in for provider commands without using any provider account or token.
docker build --quiet --tag "$image" --build-arg "BOX_UID=$(id -u)" - <<'DOCKERFILE'
FROM alpine:3.23
ARG BOX_UID
RUN apk add --no-cache bash coreutils && adduser -D -u "$BOX_UID" -h /home/box box && \
    printf '%s\n' '#!/bin/sh' 'test "$1" = --version' > /usr/local/bin/hive && chmod +x /usr/local/bin/hive && \
    printf '%s\n' '#!/bin/sh' 'test "$*" = "login --device-auth" && test -t 0 && test -t 1' > /usr/local/bin/codex && chmod +x /usr/local/bin/codex
ENV HOME=/home/box
USER box
DOCKERFILE

export HOME="$fixture"
mkdir -p "$HOME"/{.claude,.codex}/skills "$HOME/.config/gh"
echo '{}' > "$HOME/.claude.json"
for tool in .claude .codex; do
  echo private > "$HOME/$tool/skills/host-only"
  echo shared > "$HOME/$tool/login"
done
echo private > "$HOME/.config/gh/host-only"
bash src/hive-manager/cli.sh deploy --local --name "$name" --image "$image" --no-pull \
  --claude-auth host --claude-json-auth host --codex-auth host --setup apply
test -x "$HOME/.local/bin/hive-mind-shell"
docker exec --user box "$name" bash -ec '
  test -S /var/run/docker.sock && test -w /var/run/docker.sock || exit 1
  test ! -e "$HOME/.config/gh/host-only"
  for tool in .claude .codex; do
    test "$(cat "$HOME/$tool/login")" = shared
    test ! -e "$HOME/$tool/skills/host-only"
    echo isolated > "$HOME/$tool/skills/container-only"
  done
'
for tool in claude codex; do
  test "$(cat "$HOME/.$tool/skills/host-only")" = private
  test ! -e "$HOME/.$tool/skills/container-only"
  test "$(cat "$HOME/.hive-mind/overlay-$tool-skills/container-only")" = isolated
done
if [[ $OSTYPE == linux* ]]; then
  script -qec "bash src/hive-manager/cli.sh deploy --local --name $name interactive-login codex" /dev/null
fi
echo 'Verified local Docker deployment and host auth isolation'
