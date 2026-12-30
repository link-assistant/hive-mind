#!/usr/bin/env bash
set -euo pipefail
umask 077
# github-retry-ok: no upload or credential replacement on uncertain local authentication
env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$HOME/.config/gh" gh auth status
bash "$(dirname -- "$0")/scripts/copy-auth-config.sh" "$HOME/.config/gh" "/workspace/.persisted-configs/gh" hosts.yml
echo "✅ GitHub files saved and verified"
exec claude-profiles --store gitpod --skip-projects
