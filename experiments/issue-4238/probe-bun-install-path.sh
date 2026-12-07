#!/usr/bin/env bash
# Reproduce Bun's global install warning using a local package with one executable.
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/package"
cat > "$scratch/package/package.json" <<'JSON'
{"name":"hive-install-path-fixture","version":"1.0.0","bin":{"hive-install-path-fixture":"cli.js"}}
JSON
cat > "$scratch/package/cli.js" <<'JS'
#!/usr/bin/env node
console.log('installed fixture');
JS
chmod +x "$scratch/package/cli.js"

bun=$(command -v bun)
export BUN_INSTALL_CACHE_DIR="$scratch/cache"
BUN_INSTALL="$scratch/before" "$bun" install --backend=copyfile -g "$scratch/package" > "$scratch/before.log" 2>&1
grep -F 'add the global bin folder to $PATH' "$scratch/before.log"

PATH="$PATH:$scratch/after/bin" BUN_INSTALL="$scratch/after" "$bun" install --backend=copyfile -g "$scratch/package" > "$scratch/after.log" 2>&1
if grep -F 'add the global bin folder to $PATH' "$scratch/after.log"; then
  exit 1
fi
test "$("$scratch/after/bin/hive-install-path-fixture")" = 'installed fixture'
echo 'The executable works and the scoped install emits no PATH warning.'
