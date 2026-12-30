#!/usr/bin/env bash
# test-auto-fork-option.sh
#
# Tests that the --auto-fork flag is correctly recognised and propagated by
# solve.mjs, hive.mjs, and start-screen.mjs.
#
# Usage:
#   bash scripts/test-auto-fork-option.sh
#
# Exit code 0 = all --auto-fork tests pass; non-zero = a check failed.
#
# History (issue #2082): every check here used to print "Could not verify ..."
# on failure and carry on to exit 0, so the job was green whatever happened. It
# was not hypothetical — the dry-run checks below need ~30s to reach the marker
# they grep for, and were being killed by a `timeout 10s`, so the greps had been
# failing on every run. Both halves are fixed: the timeouts are realistic and a
# failed check now fails the script.

set -euo pipefail

failed=0

# Assert that a log file contains a pattern, without aborting the whole run on
# the first failure — reporting every broken check at once is more useful than
# stopping at the first.
#
# Usage: assert_log_matches <description> <regex> <logfile>
assert_log_matches() {
  local description="$1" pattern="$2" logfile="$3"
  if grep -qE "$pattern" "$logfile"; then
    echo "PASS: $description"
  else
    echo "FAIL: $description"
    echo "  expected output matching: $pattern"
    echo "  ---- last 20 lines of $logfile ----"
    tail -20 "$logfile" | sed 's/^/  /'
    echo "  ----------------------------------"
    failed=1
  fi
}

echo "Testing --auto-fork option..."

# 1. The flag is recognised at all. This is hermetic and fast: it needs no
#    network, so it still reports precisely if the dry-run checks below break for
#    environmental reasons.
echo ""
echo "Checking that --auto-fork is a documented option..."
timeout 60s ./src/cli/solve.mjs --help >solve_help.log 2>&1
assert_log_matches "solve.mjs documents --auto-fork" "auto-fork" "solve_help.log"

timeout 60s ./src/cli/hive.mjs --help >hive_help.log 2>&1
assert_log_matches "hive.mjs documents --auto-fork" "auto-fork" "hive_help.log"

# 2. Solve skips fork detection in dry runs. Exercise the real parser and
# decision with a local read-only public repository fixture instead (#4301).
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cat > "$fixture/gh" <<'STUB'
#!/bin/sh
case "$*" in
  'api repos/test/repo --jq .permissions') echo '{"push":false}' ;;
  'api repos/test/repo --jq .visibility') echo public ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$fixture/gh"
PATH="$fixture:$PATH" GH_TOKEN='' GITHUB_TOKEN='' timeout 60s node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { parseArguments } from './src/lib/cli/solve/config.mjs';
import { handleAutoForkOption } from './src/lib/github/repositories/fork-detection.mjs';
for (const enabled of [false, true]) {
  const argv = await parseArguments(undefined, () => ['https://github.com/test/repo/issues/1', enabled ? '--auto-fork' : '--no-auto-fork']);
  assert.equal(argv.autoFork, enabled);
  await handleAutoForkOption({ owner: 'test', repo: 'repo', argv, safeExit: assert.fail });
  assert.equal(Boolean(argv.fork), enabled);
}
JS
echo "PASS: solve selects fork mode only when enabled"

bash scripts/test-hive-dry-run-integration.sh --auto-fork
assert_log_matches "hive.mjs enables --auto-fork" "Auto-Fork: ENABLED" "hive_dry_run.log"

# 3. The deprecated entry point still accepts the flag rather than rejecting it
#    as unknown.
echo ""
echo "Testing deprecated start-screen.mjs accepts --auto-fork without opening a screen..."
NODE_BIN="${NODE_BIN:-$(command -v node)}"
NO_SCREEN_PATH="$fixture/without-screen"
mkdir "$NO_SCREEN_PATH"
ln -s "$NODE_BIN" "$NO_SCREEN_PATH/node"
screen_status=0
PATH="${NO_SCREEN_PATH}" HIVE_MIND_SUPPRESS_DEPRECATIONS=1 "${NODE_BIN}" ./src/cli/start-screen.mjs solve https://github.com/test/repo/issues/1 --auto-fork --dry-run >start_screen_auto_fork.log 2>&1 || screen_status=$?
if [ "$screen_status" -ne 1 ]; then
  cat start_screen_auto_fork.log
  exit 1
fi
assert_log_matches "start-screen.mjs reports screen is unavailable rather than failing on the flag" "(GNU Screen is not installed|screen.*not.*installed)" "start_screen_auto_fork.log"

if grep -q "Unknown option" start_screen_auto_fork.log; then
  echo "FAIL: start-screen.mjs rejected --auto-fork as an unknown option"
  failed=1
fi

if grep -q "start-screen is deprecated" start_screen_auto_fork.log; then
  echo "FAIL: CI compatibility coverage emitted an intentional deprecation warning"
  failed=1
fi

echo ""
if [ "$failed" -ne 0 ]; then
  echo "--auto-fork option tests FAILED"
  exit 1
fi

echo "All --auto-fork option tests passed"
