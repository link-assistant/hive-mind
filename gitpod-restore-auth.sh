#!/usr/bin/env bash
set -euo pipefail
umask 077
bash "$(dirname -- "$0")/scripts/copy-auth-config.sh" "/workspace/.persisted-configs/gh" "$HOME/.config/gh" hosts.yml
# github-retry-ok: do not start the profile watcher until the restored configuration authenticates
env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/gh" gh auth status
echo "✅ GitHub credentials restored"
exec claude-profiles --restore gitpod --watch gitpod --skip-projects --verbose --log
