#!/usr/bin/env bash
# Use the same Bun and start-command versions as the production Docker image.
set -euo pipefail

start_version=$(sed -n 's/^ARG START_COMMAND_VERSION=//p' Dockerfile)
bun_version=$(sed -n 's/^ARG HIVE_MIND_BUN_VERSION=//p' Dockerfile)
test_prefix=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/hive-task-pause.XXXXXX")
trap 'rm -rf -- "$test_prefix"' EXIT

if ! command -v bun >/dev/null || [ "$(bun --version)" != "$bun_version" ]; then
  curl -fsSL --retry 3 https://bun.sh/install | BUN_INSTALL="$test_prefix" SHELL=/bin/false bash -s "bun-v$bun_version"
  export PATH="$test_prefix/bin:$PATH"
fi
test "$(bun --version)" = "$bun_version"

# start-command runs on Bun. npm resolves the same tree against the host Node
# version, including Node-only engine policy and unused native install hooks.
(cd "$test_prefix" && bun add --backend=copyfile --exact --ignore-scripts "start-command@$start_version")
bash src/hive-manager/task/apply-start-command-fixes.sh "$test_prefix/node_modules/start-command"
export PATH="$test_prefix/node_modules/.bin:$PATH"
node experiments/issue-4289/start-command-terminal-evidence.mjs "$test_prefix/node_modules/start-command"
node experiments/issue-2530-pause-resume.mjs
node experiments/issue-4200-docker-git-config.mjs
bash experiments/issue-4311-local-deploy.sh
