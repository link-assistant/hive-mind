#!/usr/bin/env bash
# Smoke-test src/memory-check.mjs end to end on a real runner.
#
# Issue #2198: these three steps used to be inline `run: |` blocks in the
# memory-check job of .github/workflows/release.yml. They were moved here so
# that workflow stays clear of the 1350-line warning threshold enforced by
# scripts/check-file-line-limits.sh, which exists because concurrent pull
# requests cannot both extend one oversized file (issue #1593).
#
# Print the runner's resource picture, prove the
# checker passes when the thresholds are trivially satisfiable, and prove it
# *fails* when they are not -- the second half is the part that matters, since
# a checker that never fails is a false negative.
set -euo pipefail

CHECK=./src/memory-check.mjs

echo "=== System Information ==="
uname -a
echo ""
echo "=== Memory Information ==="
free -h
echo ""
echo "=== Disk Information ==="
df -h
echo ""
echo "=== CPU Information ==="
lscpu | sed -n '1,20p'
echo ""

echo "Testing with low thresholds (should pass)..."
"$CHECK" --min-memory 10 --min-disk-space 100 --exit-on-failure --json
echo ""
echo "Testing verbose output..."
"$CHECK" --min-memory 10 --min-disk-space 100 --exit-on-failure
echo ""
echo "Testing quiet mode..."
"$CHECK" --min-memory 10 --min-disk-space 100 --exit-on-failure --quiet --json
echo ""

# A crash or missing binary is not evidence of a threshold refusal.
assert_refusal() {
  local resource=$1 memory=$2 disk=$3 output status=0
  output=$("$CHECK" --min-memory "$memory" --min-disk-space "$disk" --exit-on-failure --quiet --json) || status=$?
  if [ "$status" -ne 1 ]; then
    echo "Expected $resource refusal, received status $status" >&2
    exit 1
  fi
  node --input-type=module - "$resource" "$memory" "$disk" "$output" <<'JS'
import assert from 'node:assert/strict';
const [, , resource, ram, disk, output] = process.argv;
const report = JSON.parse(output);
assert.equal(report.success, false);
for (const [name, required] of Object.entries({ram, disk})) {
  const reading = report[name];
  assert.equal(reading.required, Number(required));
  assert.equal(reading.success, name !== resource);
  const available = reading.totalAvailable ?? reading.availableMB;
  assert.ok(Number.isFinite(available) && available >= 0);
  assert.equal(reading.success, available >= reading.required);
}
JS
  echo "Confirmed $resource threshold refusal"
}
assert_refusal ram 999999999 100
assert_refusal disk 10 999999999
