#!/usr/bin/env bash
# Run the installed launcher probe on every supported fallback in a disposable tree.
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
for version in 0.48.0 1.0.0 1.0.1 1.0.2 1.0.4 1.1.0 1.1.1 1.1.2 1.2.1 1.2.2 1.2.3; do
  echo "Checking start-command $version"
  prefix="$scratch/$version"
  mkdir "$prefix"
  (cd "$prefix" && bun add --backend=copyfile --exact --ignore-scripts "start-command@$version")
  package="$prefix/node_modules/start-command"
  bash src/hive-manager/task/apply-start-command-fixes.sh "$package"
  bash src/hive-manager/task/apply-start-command-fixes.sh "$package"
  bun experiments/issue-4452-start.mjs "$package"
  bun experiments/issue-4271/start-command-list.mjs "$package" "$PWD/src/hive-manager/task/repair-records.mjs"
  node experiments/issue-4461/start-watchers.mjs "$package"
  rm -rf -- "$prefix"
done
