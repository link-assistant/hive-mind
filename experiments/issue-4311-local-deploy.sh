#!/usr/bin/env bash
# Run against a local Docker daemon. Only disposable fixture paths are shared.
set -euo pipefail
unset DOCKER_CONTEXT HIVE_MIND_STATE_DIR HIVE_MIND_SHELL_HELPER_PATH
export DOCKER_HOST=unix:///var/run/docker.sock
fixture=$(mktemp -d "${TMPDIR:-/tmp}/manager.XXXXXXXX")
name="hive-local-$(basename "$fixture" | tr '[:upper:]' '[:lower:]')"
# An optional existing image exercises the installed audit in the image gate.
image=${1:-hive-local-test:$name}
fixture_image=false
cleanup() {
  docker rm -f "$name" "$name.candidate" >/dev/null 2>&1 || :
  if $fixture_image; then docker image rm "$image" >/dev/null 2>&1 || :; fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT
if [[ -z ${1:-} ]]; then
  fixture_image=true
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
fi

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
if ! $fixture_image; then
  docker exec -i --user box "$name" bash -ec '
    launcher=$(readlink -f "$(command -v hive)")
    directory=$(dirname "$launcher")
    cd "${directory%/cli}"
    exec node --input-type=module -
  ' <<'AUDIT'
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { auditAgentConfig, repairAgentConfig } from './lib/agents/config/audit.mjs';
for (const tool of ['claude', 'codex']) {
  const marker = `/home/box/.${tool}/skills/repair-me`;
  writeFileSync(marker, 'test');
  const { findings, repairable } = auditAgentConfig({ tool });
  assert.ok(!findings.some(entry => entry.name === 'host-only'));
  const selected = repairable.filter(entry => entry.location === marker);
  assert.equal(selected.length, 1);
  assert.equal(repairAgentConfig(selected).repaired.length, 1);
  assert.ok(!existsSync(marker));
}
AUDIT
  for tool in .claude .codex; do
    test "$(cat "$HOME/$tool/skills/host-only")" = private
  done
  echo 'Verified installed Claude and Codex audit repairs inside private overlays'
elif [[ $OSTYPE == linux* ]]; then
  script -qec "bash src/hive-manager/cli.sh deploy --local --name $name interactive-login codex" /dev/null
fi
echo 'Verified local Docker deployment and host auth isolation'
