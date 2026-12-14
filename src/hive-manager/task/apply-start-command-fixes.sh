#!/usr/bin/env bash
# Install the task cleanup and exit-evidence backport in a start-command package.
set -euo pipefail

if [[ $# != 1 || ! -f $1/package.json ]]; then
  printf 'Usage: %s PATH-TO-START-COMMAND-PACKAGE\n' "$0" >&2
  exit 1
fi

directory=$(cd -- "$1" && pwd -P)
version=$(node -p 'const p = require(process.argv[1]); if (p.name !== "start-command") process.exit(1); p.version' "$directory/package.json")
case "$version" in
  0.48.0 | 1.0.0) ;;
  *)
    printf 'The Hive Mind start-command backport targets 0.48.0 and 1.0.0. Leaving %s as installed.\n' "$version" >&2
    exit 0
    ;;
esac

patch="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/start-command-$version.patch"
GIT_CEILING_DIRECTORIES="$(dirname -- "$directory")"
export GIT_CEILING_DIRECTORIES
if ! git -C "$directory" apply --reverse --check "$patch" >/dev/null 2>&1; then
  git -C "$directory" apply "$patch"
fi
