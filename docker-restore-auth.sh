#!/usr/bin/env bash
# Docker credentials can also come from the environment. Missing optional
# mounts are different from an unreadable or incomplete supplied mount.
set -euo pipefail
umask 077
backup=/home/box/.persisted-configs
copy="$(dirname -- "$0")/scripts/copy-auth-config.sh"
if [[ -e "$backup/gh" ]]; then
  bash "$copy" "$backup/gh" "$HOME/.config/gh" hosts.yml
  # github-retry-ok: a failed login must stop this invocation before solve
  env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/gh" gh auth status
  echo "✅ GitHub credentials restored"
else
  echo "No GitHub configuration mounted"
fi
if [[ -e "$backup/claude-code" ]]; then
  bash "$copy" "$backup/claude-code" "$HOME/.config/claude-code" config
  echo "✅ Claude Code configuration copied"
else
  echo "No Claude Code configuration mounted"
fi
if [[ -d "$backup/claude" ]]; then
  # A foreground watcher would prevent the wrapper from reaching solve.
  watch=(--watch docker --verbose --log)
  if [[ ${1:-} == --once ]]; then watch=(); fi
  exec claude-profiles --restore docker "${watch[@]}" --skip-projects
fi
echo "No Claude profiles mounted"
