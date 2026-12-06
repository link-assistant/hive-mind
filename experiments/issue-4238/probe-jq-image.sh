#!/usr/bin/env bash
set -euo pipefail

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

# Test the production source and copy instructions without building Hive Mind.
{
  sed -n '/^FROM .* AS jq-distribution$/p' "$root/Dockerfile"
  printf '\nFROM scratch AS payload\n'
  sed -n '/^COPY --from=jq-distribution /p' "$root/Dockerfile"
  cat <<'DOCKERFILE'

FROM alpine:3.23 AS smoke
COPY --from=payload /usr/local/ /usr/local/
USER 65534:65534
RUN jq --version && test "$(printf '%s\n' '{"result":42}' | jq -er .result)" = 42
DOCKERFILE
} > "$scratch/Dockerfile"

for platform in amd64 arm64; do
  case "$platform" in
    amd64) machine='Advanced Micro Devices X86-64' ;;
    arm64) machine='AArch64' ;;
  esac
  output="$scratch/$platform"
  docker buildx build --progress=plain --target payload --platform "linux/$platform" \
    --network=none --output "type=local,dest=$output" "$scratch"
  binary="$output/usr/local/bin/jq"
  readelf --file-header "$binary" | rg -F "$machine"
  program_headers=$(readelf --program-headers "$binary")
  if rg -q INTERP <<< "$program_headers"; then
    echo "Expected a static jq binary for linux/$platform." >&2
    exit 1
  fi
  test -x "$binary"
  test -s "$output/usr/local/share/doc/hive-mind/jq/AUTHORS"
  test -s "$output/usr/local/share/doc/hive-mind/jq/COPYING"
done

case "$(uname -m)" in
  x86_64) native=amd64 ;;
  aarch64) native=arm64 ;;
  *) echo 'Run the jq smoke test on an amd64 or arm64 worker.' >&2; exit 1 ;;
esac
docker buildx build --progress=plain --target smoke --platform "linux/$native" \
  --network=none --no-cache-filter=smoke --output=type=cacheonly "$scratch"
