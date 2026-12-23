#!/usr/bin/env bash
# Resolve the installed package, whether its bin points at src/cli/hive.mjs
# or src/hive.mjs. The runtime helpers live directly under src in both.
set -eu
launcher=$(command -v hive)
target=$(readlink -f "$launcher")
directory=$(dirname "$target")
printf '%s\n' "${directory%/cli}"
