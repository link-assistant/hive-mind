#!/bin/sh
set -eu

version=${1:?Formal AI version required}
if [ "$version" != '0.358.1' ]; then
  exec cargo install formal-ai --version "$version" --locked
fi

# Repair this published crate's yanked pin-project-lite lock entry while the
# next Formal AI crate and runtime image are being released together (#4238).
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
archive="$stage/formal-ai.crate"
source_dir="$stage/formal-ai-$version"

curl --fail --silent --show-error --location --retry 3 \
  "https://static.crates.io/crates/formal-ai/formal-ai-$version.crate" --output "$archive"
printf '%s  %s\n' '99d830536c6a8437185434b4b38b1dab94b9b3ceede5d8fa15d18af97e48a728' "$archive" | sha256sum --check
tar -xzf "$archive" -C "$stage" --no-same-owner

cargo update --manifest-path "$source_dir/Cargo.toml" --package pin-project-lite@0.2.17 --precise 0.2.19
# Require the Cargo.lock produced by updating only pin-project-lite.
printf '%s  %s\n' '74fe29c1287d8db4755f1c983799a5c241ecbb46cd499900b03123d6ee2c70dc' "$source_dir/Cargo.lock" | sha256sum --check
cargo install --path "$source_dir" --locked
