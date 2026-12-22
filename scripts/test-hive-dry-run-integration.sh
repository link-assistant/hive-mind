#!/usr/bin/env bash
# Hive deliberately skips issue fetching during dry runs. Require that branch
# and a successful exit. Matching an echoed command cannot prove propagation.
set -euo pipefail

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
node src/cli/configure-claude.mjs --settings-path "$fixture/.claude/settings.json"
mkdir -p "$fixture/.codex"
printf '%s\n' '[features]' 'remote_plugin = false' 'plugins = false' 'apps = false' > "$fixture/.codex/config.toml"
HOME="$fixture" timeout 30s ./src/cli/hive.mjs https://github.com/test/repo --dry-run --skip-claude-check --once --max-issues 1 "$@" 2>&1 | tee hive_dry_run.log
grep -Fq 'Dry-run mode: Skipping actual issue fetching' hive_dry_run.log
if grep -Fq 'Global agent configuration is not minimal' hive_dry_run.log; then exit 1; fi
echo 'PASS: hive completed dry-run discovery'

node experiments/issue-1193-hive.mjs
