#!/usr/bin/env bash
set -euo pipefail

if [[ ${HIVE_MIND_BUILD_CUSTOM_CODEX:-false} == true ]]; then
  node scripts/native-codex-packages.mjs publish
  node scripts/verify-native-codex-publish.mjs
fi
