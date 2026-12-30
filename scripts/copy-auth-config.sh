#!/usr/bin/env bash
# Copy a local credential tree. Verify staging before replacing any prior files.
set -euo pipefail
umask 077
src=$1
dest=$2
required=$3
fail() { echo "Credential copy failed: $1" >&2; exit 1; }
for dir in "$src" "$dest"; do
  physical=$(realpath -m -- "$dir")
  logical=$(realpath -ms -- "$dir")
  [[ "$physical" == "$logical" ]] || fail "linked directory"
  if [[ -e "$dir" ]]; then
    [[ -d "$dir" ]] || fail "expected a directory"
    special=$(find "$dir" ! -type f ! -type d -printf x -quit)
    [[ -z "$special" ]] || fail "linked or special file"
  fi
done
[[ -s "$src/$required" && -f "$src/$required" ]] || fail "missing or empty $required"
mkdir -p -- "$dest"
chmod 700 -- "$dest"
scratch=$(mktemp -d "$dest/.incoming.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
stage="$scratch/files"
mkdir "$stage"
cp -R -- "$src/." "$stage/"
diff -qr --no-dereference -- "$src" "$stage" >/dev/null || fail "incomplete staging"
# Keep unrelated local settings. Rename each verified regular file on the same
# filesystem, committing the credential last so a failed copy preserves it.
find "$stage" -type f -printf '%P\0' >"$scratch/list"
install_file() {
  local file=$1
  mkdir -p -- "$(dirname -- "$dest/$file")"
  chmod 600 -- "$stage/$file"
  mv -T -- "$stage/$file" "$dest/$file"
  cmp -s -- "$src/$file" "$dest/$file" || fail "verification"
}
while IFS= read -r -d '' file; do
  if [[ "$file" != "$required" ]]; then install_file "$file"; fi
done <"$scratch/list"
install_file "$required"
