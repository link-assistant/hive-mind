#!/usr/bin/env bash
# Install the task cleanup and exit-evidence backport in a start-command package.
set -euo pipefail

if [[ $# != 1 || ! -f $1/package.json ]]; then
  printf 'Usage: %s PATH-TO-START-COMMAND-PACKAGE\n' "$0" >&2
  exit 1
fi

directory=$(cd -- "$1" && pwd -P)
version=$(node -p 'const p = require(process.argv[1]); if (p.name !== "start-command") process.exit(1); p.version' "$directory/package.json")
# 1.2.2 records the recovered container start time upstream (start#313).
if [[ $version == 1.2.2 || $version == 1.2.3 || $version == 1.2.4 || $version == 1.2.5 || $version == 1.3.0 ]]; then exit 0; fi
# These 1.0 releases need the same cleanup and exit-evidence backport.
if [[ $version == 1.0.1 || $version == 1.0.2 ]]; then version=1.0.0; fi
if [[ $version == 1.1.1 || $version == 1.1.2 ]]; then version=1.1.0; fi
if [[ $version == 0.48.0 || $version == 1.0.0 || $version == 1.0.4 || $version == 1.1.0 ]]; then
  cp -- "$(dirname -- "${BASH_SOURCE[0]}")/lib/"{pending-launch,store-observations}.mjs "$directory/src/lib/"
elif [[ $version != 1.2.1 ]]; then
  printf 'No Hive Mind start-command patch for version %s.\n' "$version" >&2
  exit 0
fi

patch="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/start-command-$version.patch"
GIT_CEILING_DIRECTORIES="$(dirname -- "$directory")"
export GIT_CEILING_DIRECTORIES
apply_once() {
  if ! git -C "$directory" apply --reverse --check "$1" >/dev/null 2>&1; then
    git -C "$directory" apply "$1"
  fi
}
apply_once "$patch"
if [[ $version == 0.48.0 || $version == 1.0.0 || $version == 1.0.4 ]]; then
  apply_once "${patch%/*}/start-command-observation-lock.patch"
fi
if [[ $version == 0.48.0 ]]; then
  apply_once "${patch%.patch}-store.patch"
elif [[ $version == 1.0.0 || $version == 1.0.4 ]]; then
  # The ESM releases share the same pending reservation and observation paths.
  if [[ $version == 1.0.0 ]]; then apply_once "${patch%/*}/start-command-1.0.4.patch"; fi
  apply_once "${patch%/*}/start-command-1.0.4-store.patch"
fi
