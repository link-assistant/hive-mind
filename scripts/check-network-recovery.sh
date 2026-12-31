#!/usr/bin/env bash
# Operational tests are mandatory even when the PR selects a reduced suite.
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
node --test --test-reporter=tap --test-concurrency=1 tests/fix-dependabot-ci-4457.test.mjs tests/issue-4461-fix-checkpoint.test.mjs tests/issue-4452-{review,inventory,capabilities,progress,network,recovery,membership,intake-integrity,traffic,adapters,worker,operations}.test.mjs experiments/issue-4452-telegraf-replay.mjs | tee "$log"
grep -Fx '# skipped 0' "$log"
grep -Fx '# todo 0' "$log"
test "$(awk '/^# pass /{print $3}' "$log")" -ge 173
node scripts/check-lifecycle-cases.mjs "$log"
