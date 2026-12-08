#!/usr/bin/env bash
# docker-pr-verify-containers.sh
#
# Runs scripts/verify-docker-image.sh inside the selected freshly built image,
# plus nested-Docker default checks for DinD. With no argument, verify both.
#
# Verifies box user setup (/home/box access), development tools, AI tools, and
# configure-claude and the installed stock-runtime baseline (required).
#
# Environment:
#   IMAGE_NAME       Tag for the main image      (default: konard/hive-mind)
#   DIND_IMAGE_NAME  Tag for the DinD image      (default: konard/hive-mind-dind)
#
# Extracted from .github/workflows/release.yml to keep that file under the
# 1500-line limit enforced by scripts/check-file-line-limits.sh (issue #2082).

set -euo pipefail

IMAGE_NAME="${IMAGE_NAME:-konard/hive-mind}"
DIND_IMAGE_NAME="${DIND_IMAGE_NAME:-konard/hive-mind-dind}"
variant="${1:-both}"
case "$variant" in
  both|main|dind) ;;
  *) echo "Usage: $0 [main|dind]" >&2; exit 2 ;;
esac
codex_probe_version=$(node -p "require('./src/native-codex/recipe.json').version")

# Read each image's configured base for the build and verification logs.
BOX_BASE=$(sed -n 's/^ARG HIVE_MIND_BOX_IMAGE=//p' Dockerfile)
BOX_DIND_BASE=$(sed -n 's/^ARG HIVE_MIND_BOX_IMAGE=//p' Dockerfile.dind)
[ -n "${BOX_BASE}" ] || { echo "ERROR: no box base image found in Dockerfile" >&2; exit 1; }
[ -n "${BOX_DIND_BASE}" ] || { echo "ERROR: no box-dind base image found in Dockerfile.dind" >&2; exit 1; }

verified_images=()
if [[ $variant != dind ]]; then
  echo "=== Verifying hive-mind Docker image ==="
  echo "Base: ${BOX_BASE} (pinned) + AI-specific tools"
  echo ""
  docker run --rm \
    -v "$(pwd)/scripts/verify-docker-image.sh:/verify-docker-image.sh:ro" \
    "${IMAGE_NAME}:test" \
    bash /verify-docker-image.sh
  verified_images+=("${IMAGE_NAME}:test")
fi

if [[ $variant != main ]]; then
  echo ""
  echo "=== Verifying hive-mind Docker-in-Docker image ==="
  echo "Base: ${BOX_DIND_BASE} (pinned) + AI-specific tools"
  docker run --rm --privileged \
    -v "$(pwd)/scripts/verify-docker-image.sh:/verify-docker-image.sh:ro" \
    "${DIND_IMAGE_NAME}:test" \
    bash /verify-docker-image.sh
  verified_images+=("${DIND_IMAGE_NAME}:test")
fi

for verified_image in "${verified_images[@]}"; do
  echo "Checking installed Formal AI configuration and native Codex usage authority: ${verified_image}"
  docker run --rm --network none \
    --env "CODEX_PROBE_VERSION=${codex_probe_version}" \
    -v "$(pwd)/experiments/issue-3785/probe-formal-ai-codex-auth.mjs:/probe-formal-ai-codex-auth.mjs:ro" \
    -v "$(pwd)/experiments/issue-3785/probe-codex-native-limits-generation.py:/probe-codex-native-limits-generation.py:ro" \
    -v "$(pwd)/experiments/issue-3785/probe-codex-native-auth-identity.py:/probe-codex-native-auth-identity.py:ro" \
    -v "$(pwd)/experiments/issue-3785:/hive-native-probes:ro" \
    --entrypoint bash "${verified_image}" -c '
      set -euo pipefail
      native_hive_root=$(dirname "$(dirname "$(readlink -f "$(command -v hive)")")")
      node --max-old-space-size=128 /probe-formal-ai-codex-auth.mjs "$(command -v formal-ai)" "$native_hive_root"
      python3 /probe-codex-native-auth-identity.py "$HIVE_MIND_IMAGE_NATIVE_BIN/codex"
      for mutation in none logout replace malformed; do
        python3 /probe-codex-native-limits-generation.py "$HIVE_MIND_IMAGE_NATIVE_BIN/codex" --mutation "$mutation"
      done
      for scenario in directory database; do
        python3 /hive-native-probes/probe-codex-native-sqlite-lifetime.py "$HIVE_MIND_IMAGE_NATIVE_BIN/codex" --case "$scenario"
      done
      for scenario in recovery peers startup; do
        python3 "/hive-native-probes/probe-codex-native-sqlite-$scenario.py" "$HIVE_MIND_IMAGE_NATIVE_BIN/codex"
        python3 "/hive-native-probes/probe-codex-native-sqlite-$scenario.py" "$HIVE_MIND_IMAGE_NATIVE_BIN/codex" --without-path-selector
      done
      python3 /hive-native-probes/probe-codex-native-sqlite-performance.py "$HIVE_MIND_IMAGE_NATIVE_BIN/codex"
    '
done

if [[ $variant != main ]]; then
  bash scripts/verify-dind-exec-defaults.sh "${DIND_IMAGE_NAME}:test"
fi

node scripts/docker-pr-verify-mount-backing.mjs "$variant"

echo ""
echo "All selected system and development tool checks passed ($variant)!"
