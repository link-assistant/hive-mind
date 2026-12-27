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
      hive_src=$(dirname "$(dirname "$(readlink -f "$(command -v hive)")")")
      sqlite_config=$(node "$hive_src/codex-state/operator.mjs")
      export CODEX_SQLITE_HOME="$HOME/.codex/.hive-mind-sqlite"
      stock_args=(-c cli_auth_credentials_store=file
        -c features.memories=false -c features.external_agent_memory_import=false
        -c "$sqlite_config")
      if [[ ${1-} == logout ]] && [[ -z ${HIVE_MIND_PARENT_SESSION_ID-} || ${HIVE_MIND_USE_ROUTER-} != 1 || -z ${HIVE_MIND_ROUTER_TOKEN-} ]]; then
        export CODEX_HOME="$HOME/.codex/.hive-mind-auth"
      fi
      if [[ ${1-} == login && -z ${HIVE_MIND_PARENT_SESSION_ID-} ]]; then
        /home/box/.bun/bin/codex "${stock_args[@]}" "$@"
        # A first login creates a regular auth.json. Publish it for tasks and
        # the router before returning success to the operator.
        node "$hive_src/codex-state/operator.mjs" >/dev/null
        exit
      fi
      exec /home/box/.bun/bin/codex "${stock_args[@]}" "$@"
    fi
    ;;
  gemini)
    if [[ -v GEMINI_AUTH_HOME || -v HIVE_MIND_GEMINI_AUTH_IDENTITY ||
          -v GEMINI_HISTORY_HOME || -v HIVE_MIND_GEMINI_HISTORY_IDENTITY ]]; then
      exec /home/box/.hive-native/bin/gemini "$@"
    fi
    ;;
  opencode)
    case "${1-}" in
      -v|--version|-h|--help) exec /home/box/.bun/bin/opencode "$@" ;;
      run|auth|models|mcp) set -- --standalone "$@" ;;
    esac
    config_dir=${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}
    if [[ -z ${OPENCODE_CONFIG-} && -f "$config_dir/config.json" &&
          ! -e "$config_dir/opencode.json" && ! -e "$config_dir/opencode.jsonc" ]]; then
      export OPENCODE_CONFIG="$config_dir/config.json"
    fi
    hive_src=$(dirname "$(dirname "$(readlink -f "$(command -v hive)")")")
    OPENCODE_CONFIG_CONTENT=$(node "$hive_src/lib/agents/opencode/task-config.mjs")
    export OPENCODE_CONFIG_CONTENT
    ;;
esac
exec "/home/box/.bun/bin/$tool" "$@"
