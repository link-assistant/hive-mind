#!/usr/bin/env bash
# Keep explicitly selected native storage on the verified adapter while the
# stock CLI can be replaced independently by Bun.
set -eu
tool=${0##*/}
case "$tool" in
  codex)
    if [[ ${HIVE_MIND_ALLOW_STOCK_CODEX-1} != 1 || -v CODEX_AUTH_HOME || -v HIVE_MIND_CODEX_AUTH_IDENTITY ||
          -v CODEX_ROLLOUT_HOME || -v CODEX_SESSION_INDEX_HOME ||
          -v CODEX_MESSAGE_HISTORY_HOME || -v CODEX_ROLLOUT_MAINTENANCE_HOME ]]; then
      if [[ ! -x /home/box/.hive-native/bin/codex ]]; then
        echo 'The selected Codex options require an image built with HIVE_MIND_BUILD_CUSTOM_CODEX=true.' >&2
        exit 1
      fi
      exec /home/box/.hive-native/bin/codex "$@"
    fi
    case "${1-}" in
      -V|--version|-h|--help|update) exec /home/box/.bun/bin/codex "$@" ;;
    esac
    if [[ ${CODEX_HOME:-$HOME/.codex} == "$HOME/.codex" ]]; then
      hive_src=$(dirname "$(readlink -f "$(command -v hive)")")
      sqlite_config=$(node "$hive_src/codex-state/operator.mjs")
      export CODEX_SQLITE_HOME="${CODEX_SQLITE_HOME:-$HOME/.codex/.hive-mind-sqlite}"
      if [[ ${1-} == logout ]] && [[ -z ${HIVE_MIND_PARENT_SESSION_ID-} || ${HIVE_MIND_USE_ROUTER-} != 1 || -z ${HIVE_MIND_ROUTER_TOKEN-} ]]; then
        export CODEX_HOME="$HOME/.codex/.hive-mind-auth"
      fi
      exec /home/box/.bun/bin/codex -c cli_auth_credentials_store=file \
        -c features.memories=false -c features.external_agent_memory_import=false \
        -c "$sqlite_config" "$@"
    fi
    ;;
  gemini)
    if [[ -v GEMINI_AUTH_HOME || -v HIVE_MIND_GEMINI_AUTH_IDENTITY ||
          -v GEMINI_HISTORY_HOME || -v HIVE_MIND_GEMINI_HISTORY_IDENTITY ]]; then
      exec /home/box/.hive-native/bin/gemini "$@"
    fi
    ;;
esac
exec "/home/box/.bun/bin/$tool" "$@"
