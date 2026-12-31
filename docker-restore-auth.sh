#!/usr/bin/env bash
# Docker credentials can also come from the environment. Missing optional
# mounts are different from an unreadable or incomplete supplied mount.
set -euo pipefail
umask 077
backup=/home/box/.persisted-configs
copy="$(dirname -- "$0")/scripts/copy-auth-config.sh"
# Compose short bind syntax creates empty directories for absent host paths.
# Only those empty mounts are optional. A failed inspection or an incomplete
# nonempty config still stops startup before solve.
mounted() {
  local source="$1" entry
  [[ -e "$source" || -L "$source" ]] || return 1
  [[ -d "$source" && ! -L "$source" ]] || { echo "Invalid credential directory" >&2; exit 1; }
  if [[ ${2:-} == --compose ]]; then
    entry=$(find "$source" -mindepth 1 -print -quit) || exit 1
    [[ -n "$entry" ]] || return 1
  fi
}
if mounted "$backup/gh" "${2:-}"; then
  bash "$copy" "$backup/gh" "$HOME/.config/gh" hosts.yml
  # github-retry-ok: a failed login must stop this invocation before solve
  env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/gh" gh auth status
  echo "✅ GitHub credentials restored"
else
  echo "No GitHub configuration mounted"
fi
if mounted "$backup/claude-code" "${2:-}"; then
  bash "$copy" "$backup/claude-code" "$HOME/.config/claude-code" config
  echo "✅ Claude Code configuration copied"
else
  echo "No Claude Code configuration mounted"
fi
if mounted "$backup/claude" "${2:-}"; then
  # A foreground watcher would prevent the wrapper from reaching solve.
  watch=(--watch docker --verbose --log)
  if [[ ${1:-} == --once ]]; then watch=(); fi
  exec claude-profiles --restore docker "${watch[@]}" --skip-projects
fi
echo "No Claude profiles mounted"
