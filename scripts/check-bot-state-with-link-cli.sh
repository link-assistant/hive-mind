#!/usr/bin/env bash
set -euo pipefail

version=$(sed -n 's/^ARG LINK_CLI_VERSION=//p' Dockerfile)
install_dir="$RUNNER_TEMP/link-cli"
PATH="$PATH:$install_dir/bin" CARGO_BUILD_JOBS=2 CARGO_PROFILE_RELEASE_OPT_LEVEL=1 \
  CARGO_INSTALL_ROOT="$install_dir" sh scripts/install-image-crate.sh link-cli "$version"

export HIVE_MIND_CLINK="$install_dir/bin/clink"
export HIVE_MIND_REQUIRE_CLINK=1
node --test --test-concurrency=1 --experimental-test-coverage \
  --test-coverage-include='src/lib/telegram/state/instance-*.mjs' \
  --test-coverage-include='src/lib/telegram/state/state-*.mjs' \
  --test-coverage-include='src/lib/runtime/state-lock.mjs' tests/test-issue-4143-*.test.mjs
