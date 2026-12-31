#!/usr/bin/env bash
# simulate-fresh-merge.sh
#
# Simulates a fresh merge of the current PR branch with the latest base branch.
# This ensures CI checks run against the actual merge result, not a stale merge preview.
#
# Usage:
#   BASE_REF=main bash scripts/simulate-fresh-merge.sh
#
# Environment variables:
#   BASE_REF  The base branch to merge with (e.g. "main"). Required.
#
# Exit code 0 = merge succeeded or not needed; non-zero = merge conflict detected.
#
# See docs/case-studies/issue-1141 for why this is critical.

set -euo pipefail

git check-ref-format "refs/heads/$BASE_REF"
echo "=== Synchronizing PR with latest $BASE_REF ==="
echo "This prevents stale merge preview issues (see issue #1141)"
echo ""

# Configure git for merge. The 41898282+ prefix is what attributes the commit to
# the github-actions[bot] account; without it the commit is "unattributed" and
# the Main ruleset's require_extra_approval_for_unattributed_changes demands a
# human approval before the pull request can merge (issue #2175).
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git config user.name "github-actions[bot]"

# Fetch the latest base branch
echo "Fetching latest $BASE_REF..."
# Under the shared transient-fault retry loop (issue #3552).
node "$(dirname "$0")/github-retry.mjs" git fetch --no-tags origin "refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF"

# Get current and base branch info
CURRENT_SHA=$(git rev-parse HEAD)
BASE_SHA=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
TRACKING_SHA=$(git rev-parse --verify "refs/remotes/origin/$BASE_REF^{commit}")
if [[ "$BASE_SHA" != "$TRACKING_SHA" ]]; then
  echo "::error::The fetched base and its tracking ref disagree."
  exit 1
fi

echo "Current checkout (merge preview): $CURRENT_SHA"
echo "Latest base branch ($BASE_REF): $BASE_SHA"
echo ""

# Check if base branch has new commits not in the merge preview
BEHIND_COUNT=$(git rev-list --count "HEAD..$BASE_SHA")

if [ "$BEHIND_COUNT" -eq 0 ]; then
  echo "Merge preview is up-to-date with $BASE_REF. No simulation needed."
else
  echo "Base branch has $BEHIND_COUNT new commit(s) since PR was opened/synced."
  echo "Simulating fresh merge to validate actual merge result..."
  echo ""

  # Attempt to merge the latest base branch
  if git merge --no-edit "$BASE_SHA" && git merge-base --is-ancestor "$BASE_SHA" HEAD && git merge-base --is-ancestor "$CURRENT_SHA" HEAD; then
    echo ""
    echo "Fresh merge simulation successful!"
    echo "Checks will now run against the up-to-date merged state."
  else
    echo ""
    echo "::error::Could not verify a merge containing both the PR and fetched base. Check Git diagnostics above."
    exit 1
  fi
fi
echo ""
