#!/usr/bin/env bash
set -euo pipefail

LIMIT=1500
WARN_THRESHOLD=1350
exec node "$(dirname "$0")/check-tracked-files.mjs" lines "$WARN_THRESHOLD" "$LIMIT"
