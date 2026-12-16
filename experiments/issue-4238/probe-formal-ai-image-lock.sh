#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

export CARGO_TRACE="$stage/cargo.trace"
cat > "$stage/cargo" <<'STUB'
#!/bin/sh
printf '%s\n' "$@" > "$CARGO_TRACE"
STUB
cat > "$stage/curl" <<'STUB'
#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--output' ]; then
    printf '%s\n' 'invalid crate bytes' > "$2"
    exit 0
  fi
  shift
done
exit 1
STUB
chmod +x "$stage/cargo" "$stage/curl"
export PATH="$stage:$PATH"

sh "$root/scripts/install-image-crate.sh" formal-ai 0.359.8
printf '%s\n' install formal-ai --version 0.359.8 --locked > "$stage/expected"
cmp "$stage/expected" "$CARGO_TRACE"
printf '%s\n' 'An unaffected release uses the locked registry install.'

rm "$CARGO_TRACE"
reject_invalid_archive() {
  if sh "$root/scripts/install-image-crate.sh" "$1" "$2" > "$stage/integrity.log" 2>&1; then
    printf '%s\n' 'The installer accepted an invalid archive.' >&2
    exit 1
  fi
  test ! -e "$CARGO_TRACE"
  grep -q 'FAILED' "$stage/integrity.log"
}
reject_invalid_archive formal-ai 0.358.1
reject_invalid_archive formal-ai 0.359.9
reject_invalid_archive link-cli 3.6.2
