#!/usr/bin/env bash
# Upload files as assets of an existing GitHub release.
#
# Replaces softprops/action-gh-release@v2, which is a Node 20 JavaScript action.
# GitHub deprecated Node 20 on its runners, so every workflow run using it emits:
#
#   Node.js 20 is deprecated. The following actions target Node.js 20 but are
#   being forced to run on Node.js 24: softprops/action-gh-release@v2.
#   https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/
#
# `gh` ships with the runner image and is not a JavaScript action, so it cannot
# go stale the same way (issue #2175).
#
# Usage: bash scripts/upload-release-assets.sh <tag> <file>...
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <tag> <file>..." >&2
  exit 1
fi

exec node "$(dirname "$0")/upload-assets.mjs" "$@"
