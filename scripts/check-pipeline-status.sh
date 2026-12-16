#!/usr/bin/env bash
# Turn failures and unexplained cancellations into a failing Pipeline Status.
#
# GitHub reports a job killed by `timeout-minutes` as "cancelled", not
# "failed". Only a synchronize run can be replaced by a newer commit. A
# missing head, a timeout or a cancellation in an independent run must fail
# the gate (issues #3785 and #4025).
#
# Inputs (environment):
#   NEEDS_JSON      toJSON(needs) (required)
#   IS_MAIN         "true" on refs/heads/main in the release workflow
#   ALLOW_COMMIT_SUPERSESSION  "true" where a newer commit can cancel this run
#   RUN_SHA         the commit this run tests (the PR head for pull requests)
#   HEAD_REF        the ref whose head is compared with RUN_SHA
#                   (refs/pull/N/head for pull requests, refs/heads/X otherwise)
#   BRANCH_HEAD_SHA overrides the `git ls-remote` lookup (tests)
#   GIT_REMOTE      remote to query (default: origin)
#   PIPELINE_STATUS_VERBOSE=1 prints the gate's reasoning to stderr (off by default)
#   GITHUB_OUTPUT   receives superseded=true for a run cancelled by a newer commit
set -euo pipefail

: "${NEEDS_JSON:?NEEDS_JSON is required (pass toJSON(needs))}"
IS_MAIN="${IS_MAIN:-false}"
allow_commit_supersession="${ALLOW_COMMIT_SUPERSESSION:-false}"
git_remote="${GIT_REMOTE:-origin}"
verbose="${PIPELINE_STATUS_VERBOSE:-0}"

trace() { [ "$verbose" = "1" ] && echo "[pipeline-status] $*" >&2 || true; }

select_by_result() {
  NEEDS_JSON="$NEEDS_JSON" WANT_RESULT="$1" node --input-type=module -e '
    const needs = JSON.parse(process.env.NEEDS_JSON);
    const jobs = Object.entries(needs)
      .filter(([, value]) => value.result === process.env.WANT_RESULT)
      .map(([name]) => name);
    console.log(jobs.join(", "));
  '
}

# Succeeds only when the ref has moved past the commit this run tests.
run_is_superseded() {
  local head="${BRANCH_HEAD_SHA:-}"
  if [ -z "${RUN_SHA:-}" ] || [ -z "${HEAD_REF:-}" ]; then
    echo "RUN_SHA or HEAD_REF is unset, so the gate cannot tell whether a newer commit superseded this run."
    return 1
  fi
  if [ -z "$head" ]; then
    # Retried (issue #3552): a transient fault would otherwise fail the gate closed.
    head="$(node "$(dirname "${BASH_SOURCE[0]}")/github-retry.mjs" git ls-remote "$git_remote" "$HEAD_REF" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
  fi
  trace "RUN_SHA=${RUN_SHA} HEAD_REF=${HEAD_REF} head=${head:-<unresolved>}"
  if [ -z "$head" ]; then
    echo "Could not resolve ${HEAD_REF}, so the gate cannot tell whether a newer commit superseded this run."
    return 1
  fi
  echo "This run tests ${RUN_SHA}; ${HEAD_REF} is at ${head}."
  [ "$head" != "$RUN_SHA" ]
}

# Issue #4029: any result other than success, skipped, failure or cancelled
# (e.g. "abandoned" for a job that never got a runner, seen in
# js-ai-driven-development-pipeline-template run 42674292671) means the job
# did not prove anything, so the gate fails closed instead of passing.
select_unknown_results() {
  NEEDS_JSON="$NEEDS_JSON" node --input-type=module -e '
    const known = new Set(["success", "skipped", "failure", "cancelled"]);
    const jobs = Object.entries(JSON.parse(process.env.NEEDS_JSON))
      .filter(([, value]) => !known.has(value?.result))
      .map(([name, value]) => `${name} (${value?.result ?? "no result"})`);
    console.log(jobs.join(", "));
  '
}

failed="$(select_by_result failure)"
cancelled="$(select_by_result cancelled)"
unknown="$(select_unknown_results)"

echo "Failed jobs:    ${failed:-<none>}"
echo "Cancelled jobs: ${cancelled:-<none>}"
[ -z "$unknown" ] || echo "Other results:  ${unknown}"

status=0
superseded=false

if [ -n "$failed" ]; then
  echo "::error::Pipeline failed. Failing jobs: ${failed}"
  status=1
fi

if [ -n "$unknown" ]; then
  echo "::error::Pipeline has jobs that neither succeeded nor were skipped: ${unknown}. They did not run to completion, so nothing they check was verified."
  status=1
fi

if [ -n "$cancelled" ]; then
  if [ "$IS_MAIN" = "true" ]; then
    echo "::error::Pipeline has cancelled jobs on main: ${cancelled}. A newer commit cannot cancel this run. Check its job logs for a timeout or manual cancellation."
    status=1
  elif [ "$allow_commit_supersession" != "true" ]; then
    echo "::error::Pipeline has cancelled jobs: ${cancelled}. A newer commit cannot explain this cancellation because this run is in a separate concurrency group. Check its job logs for a timeout or manual cancellation."
    status=1
  elif run_is_superseded; then
    echo "::notice::Cancelled jobs: ${cancelled}. A newer commit superseded this run."
    superseded=true
  else
    echo "::error::Pipeline has cancelled jobs: ${cancelled}, but no newer commit superseded this run. A job that hits 'timeout-minutes' is reported as cancelled; see its log."
    status=1
  fi
fi

if [ "$status" -eq 0 ]; then
  if [ "$superseded" = "false" ]; then
    echo "All required jobs succeeded or were legitimately skipped."
  elif [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo 'superseded=true' >> "$GITHUB_OUTPUT"
  fi
fi

exit "$status"
