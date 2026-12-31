#!/usr/bin/env bash
# create-manifest-list.sh
#
# Push the multi-platform manifest list for one image, from the per-platform
# digests the matrix builds uploaded as artifacts.
#
# Why this is a script (issue #2198):
#   The same six lines were inlined in four jobs of release.yml, and each copy
#   built the `docker buildx imagetools create` argument list through unquoted
#   command substitution:
#
#     docker buildx imagetools create $(jq -cr '.tags | map("-t " + .) | join(" ")' ...) \
#       $(printf '<image>@sha256:%s ' *)
#
#   The word splitting was intentional, but shellcheck cannot tell that apart
#   from a bug (SC2046), so the whole release workflow could not pass actionlint
#   — see .github/workflows/workflows.yml. Building an explicit array says the
#   same thing without relying on splitting, and one copy can be tested.
#
# Usage:
#   IMAGE_NAME=owner/image DIGESTS_DIR=/tmp/digests bash scripts/create-manifest-list.sh
#
# Environment:
#   IMAGE_NAME                   Required. Image repository the digests belong to.
#   DIGESTS_DIR                  Directory of digest files, one per platform, each
#                                named after the digest without the "sha256:"
#                                prefix. Default: /tmp/digests
#   DOCKER_METADATA_OUTPUT_JSON  Required. Exported by docker/metadata-action;
#                                its `.tags` become the -t arguments.
#   DRY_RUN                      When "true", print the command instead of running
#                                it. Used by tests/test-issue-2198-manifest-list.mjs.

set -euo pipefail

if [[ -z "${IMAGE_NAME:-}" || -z "${DOCKER_METADATA_OUTPUT_JSON:-}" ]]; then
  echo "::error::IMAGE_NAME and DOCKER_METADATA_OUTPUT_JSON are required" >&2
  exit 1
fi
exec node "$(dirname "$0")/lib/create-manifest-list.mjs"
