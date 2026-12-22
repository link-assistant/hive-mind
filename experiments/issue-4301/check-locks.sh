#!/bin/sh
# Exercise real downloads, archive integrity and Cargo resolution without compiling.
set -eu
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
export REAL_CARGO="$(command -v cargo)"
cat > "$stage/cargo" <<'STUB'
#!/bin/sh
set -eu
if [ "$1" = install ]; then
  test "$2" = --path && test "$4" = --locked || exit 1
  ! grep -F 'version = "1.0.229"' "$3/Cargo.lock" || exit 1
  exec "$REAL_CARGO" metadata --locked --no-deps --format-version 1 --manifest-path "$3/Cargo.toml" >/dev/null
fi
exec "$REAL_CARGO" "$@"
STUB
chmod +x "$stage/cargo"
export PATH="$stage:$PATH"
sh scripts/install-image-crate.sh link-cli 3.6.2
sh scripts/install-image-crate.sh formal-ai 0.359.9
