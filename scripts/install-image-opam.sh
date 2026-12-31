#!/usr/bin/env bash
# Source: https://github.com/ocaml/opam/releases/tag/2.6.1
# Refresh the asset IDs and SHA-256 digests together when changing OPAM_VERSION.
set -euo pipefail
version=${1:?expected OPAM_VERSION}
bin=${2:?expected installation directory}
if [[ $version != 2.6.1 ]]; then
  echo "Missing opam release checksums for $version" >&2
  exit 1
fi
arch=$(uname -m)
case "$arch" in
  aarch64) arch=arm64 ;;
  armv7l) arch=armhf ;;
esac
case "$arch" in
  arm64) asset=618596739; checksum=8b24ef2f3f44a31763f54878454fb52afa1f2db7e00abed58b8d4e7ee7e290a6 ;;
  armhf) asset=618597472; checksum=c46d89cb1fff3968df4d6f0123741509104250d8911f59beffda361f72803a26 ;;
  i686) asset=618596192; checksum=8741f1ea1593e0f1623c32af57be741931741765fec77c2d710bca6c2b8b572d ;;
  ppc64le) asset=618595856; checksum=c9320355783f40a1fbdc8934426713a2d55a1f706dcf11c962d31b1e4f2f819d ;;
  riscv64) asset=618596527; checksum=38ea16b9387037c337235a8eff6b88e62c85d49bfff798fc2774e7cb5e9c65e3 ;;
  s390x) asset=618596903; checksum=9c2942abbcd887b0e64df317dd078fd19f47b14048d83bcfab306ad1614cc3cc ;;
  x86_64) asset=618596372; checksum=b533d393a6967150d6ef41cb3d71e147e93ecbabeb59e921aa412c0ae79ebe3d ;;
  *) echo "No opam Linux release for $arch" >&2; exit 1 ;;
esac

mkdir -p "$bin"
tmp=$(mktemp "$bin/.opam.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
download() {
  curl -fsSL --proto '=https' --retry 3 --connect-timeout 15 --max-time 120 -o "$tmp" "$@"
}
if ! download "https://github.com/ocaml/opam/releases/download/$version/opam-$version-$arch-linux"; then
  echo "opam release download failed, trying GitHub asset $asset" >&2
  download -H 'Accept: application/octet-stream' "https://api.github.com/repos/ocaml/opam/releases/assets/$asset"
fi
if ! printf '%s  %s\n' "$checksum" "$tmp" | sha256sum -c -; then
  echo "opam checksum verification failed for $arch" >&2
  exit 1
fi
chmod 755 "$tmp"
actual=$("$tmp" --version)
if [[ $actual != "$version" ]]; then
  echo "Expected opam $version, got $actual" >&2
  exit 1
fi
mv -fT "$tmp" "$bin/opam"
