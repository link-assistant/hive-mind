#!/usr/bin/env bash
# verify-chart-yaml.sh
#
# Verifies that the Helm chart's Chart.yaml contains all required fields:
# name, version, and appVersion.
#
# Usage:
#   bash scripts/verify-chart-yaml.sh
#
# Exit code 0 = Chart.yaml is valid; non-zero = required field missing or file not found.

set -euo pipefail

echo "Verifying Chart.yaml structure..."
if [ ! -f "helm/hive-mind/Chart.yaml" ]; then
  echo "Chart.yaml not found"
  exit 1
fi

# Helm lint validates YAML syntax in the preceding step. Check the scalar
# fields consumed by the release job, including duplicates and empty keys.
for field in name version appVersion; do
  if ! awk -v key="$field" '
    $0 ~ "^" key ":" {
      count++
      sub(/^[^:]+:[[:space:]]*/, "")
      sub(/[[:space:]]*#.*/, "")
      if ($0 ~ /[[:alnum:]]/) populated++
    }
    END { exit !(count == 1 && populated == 1) }
  ' helm/hive-mind/Chart.yaml; then
    echo "Expected one nonempty $field in Chart.yaml"
    exit 1
  fi
done

echo "Chart.yaml structure is valid"
