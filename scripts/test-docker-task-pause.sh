#!/usr/bin/env bash
# Use the same Bun and start-command versions as the production Docker image.
set -euo pipefail

start_version=$(sed -n 's/^ARG START_COMMAND_VERSION=//p' Dockerfile)
bun_version=$(sed -n 's/^ARG HIVE_MIND_BUN_VERSION=//p' Dockerfile)
test_prefix=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/hive-task-pause.XXXXXX")
trap 'rm -rf -- "$test_prefix"' EXIT

if ! command -v bun >/dev/null || [ "$(bun --version)" != "$bun_version" ]; then
  # The installer downloads the archive separately. Retry that transfer too.
  curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 https://bun.sh/install -o "$test_prefix/install-bun.sh"
  for attempt in 1 2 3; do
    if BUN_INSTALL="$test_prefix" SHELL=/bin/false bash "$test_prefix/install-bun.sh" "bun-v$bun_version"; then
      break
    fi
    if [ "$attempt" -eq 3 ]; then exit 1; fi
    sleep "$attempt"
  done
  export PATH="$test_prefix/bin:$PATH"
fi
test "$(bun --version)" = "$bun_version"
HIVE_MIND_REQUIRE_BUN=1 node --test tests/issue-3785-bun-native-install.test.mjs
bun experiments/issue-4461/merge-notice.mjs

# start-command runs on Bun. npm resolves the same tree against the host Node
# version, including Node-only engine policy and unused native install hooks.
(cd "$test_prefix" && bun add --backend=copyfile --exact --ignore-scripts "start-command@$start_version")
bash src/hive-manager/task/apply-start-command-fixes.sh "$test_prefix/node_modules/start-command"
export PATH="$test_prefix/node_modules/.bin:$PATH"
# Exercise the image's repair check even when PR Docker builds are disabled.
bun experiments/issue-4452-start.mjs "$test_prefix/node_modules/start-command"
bun experiments/issue-4271/start-command-list.mjs "$test_prefix/node_modules/start-command" "$PWD/src/hive-manager/task/repair-records.mjs"
node experiments/issue-4461/start-watchers.mjs "$test_prefix/node_modules/start-command"
bash experiments/issue-4461/start-compat.sh
node experiments/issue-4289/start-command-terminal-evidence.mjs "$test_prefix/node_modules/start-command"
# Small disposable Node fixtures, not the full box base.
DOCKER_BUILD_LAYER_GIB=2 DOCKER_BUILD_TRANSIENT_GIB=1 bash scripts/docker-build-space.sh
node experiments/issue-2530-pause-resume.mjs
node experiments/issue-4471-docker.mjs
node experiments/issue-4466/docker-inspect.mjs
node scripts/npm-install-with-retry.mjs ci --prefix experiments/issue-4461/stock-cli --ignore-scripts --no-audit --no-fund
python3 scripts/verify-agent-package.py experiments/issue-4461/stock-cli @openai/codex-linux-x64
HIVE_MIND_CODEX_BINARY="$PWD/experiments/issue-4461/stock-cli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex" node experiments/issue-4200-docker-git-config.mjs
bash experiments/issue-4311-local-deploy.sh

bash experiments/issue-1193-sidecars.sh
