#!/usr/bin/env bash
# Install the PR's npm package, with the same files/dependencies as a release.
# The build context is read-only; generated archives never enter the image layer.
set -euo pipefail
package_source=${1:?source directory required}
package_stage=$(mktemp -d /tmp/hive-mind-package-XXXXXX)
trap 'rm -rf "$package_stage"' EXIT
package_archive=$(cd "$package_source" && npm pack --ignore-scripts --silent --pack-destination "$package_stage")
package_archive="$package_stage/$package_archive"
test -f "$package_archive"
# These are runtime inputs, not development scripts mounted into a test image.
package_files=$(tar -tzf "$package_archive")
for package_file in src/cli/hive.mjs src/hive-manager/cli.sh src/verify-agent-runtime.mjs src/codex-stock-skills-{0.164.0,0.172.0}.json; do
  grep -Fx "package/$package_file" >/dev/null <<<"$package_files"
done
# The executables must never return to the main tarball (npm refused it with E413).
if grep -q '^package/src/native-codex/runtime/' <<<"$package_files"; then
  echo "ERROR: agent executables may not be bundled." >&2
  exit 1
fi
# Native byte admission requires independent files, including package metadata;
# Bun's default hardlinks would alias its writable package cache.
bun install --backend=copyfile -g "$package_archive"
package_version=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$package_source/package.json")
test "$(hive --version)" = "$package_version"
test "$(hive-manager --version)" = "$package_version"
