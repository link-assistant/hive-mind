#!/bin/sh
set -eu

crate=${1:?crate required}
version=${2:?version required}
# Published lockfiles are immutable. Only repair known archives and verify
# the whole resulting lock before compiling. New releases use their own lock.
case "$crate:$version" in
  formal-ai:0.358.1) # #4238
    archive_sha=99d830536c6a8437185434b4b38b1dab94b9b3ceede5d8fa15d18af97e48a728
    lock_sha=74fe29c1287d8db4755f1c983799a5c241ecbb46cd499900b03123d6ee2c70dc ;;
  formal-ai:0.359.9)
    archive_sha=d2cba5755152d8319d27ad095e75b1d4b981f9db65f7fce2bd8457cc70c08ae9
    lock_sha=8aa1bd40f3f41fcdf72002d0dedbcbd12c98f3595680a8aaf8ce8875ea9d96f0 ;;
  link-cli:3.6.2)
    archive_sha=9c6535e0263364e403a0557e1a4aa8a3619806c1d21ceb6737640d70945c26ff
    lock_sha=594f4c11ff84db20eba45e0d77396ecaf3ea6cb48e025f2d94f8067f74a10bfd ;;
  *) exec cargo install "$crate" --version "$version" --locked ;;
esac

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
archive="$stage/$crate.crate"
source_dir="$stage/$crate-$version"
curl --fail --silent --show-error --location --retry 3 --retry-all-errors --connect-timeout 15 --max-time 120 \
  "https://static.crates.io/crates/$crate/$crate-$version.crate" --output "$archive"
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum --check
tar -xzf "$archive" -C "$stage" --no-same-owner

update() {
  cargo update --manifest-path "$source_dir/Cargo.toml" --package "$1" --precise "$2"
}
if [ "$version" = '0.358.1' ]; then
  update pin-project-lite@0.2.17 0.2.19
else
  # The serde update also moves serde_core and serde_derive off yanked 1.0.229.
  update serde@1.0.229 1.0.230
  if [ "$crate" = link-cli ]; then
    update serde_json@1.0.154 1.0.157
  fi
fi
printf '%s  %s\n' "$lock_sha" "$source_dir/Cargo.lock" | sha256sum --check
cargo install --path "$source_dir" --locked
