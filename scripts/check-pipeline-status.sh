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
#   REQUIRED_SUCCESS_JOBS  space-separated jobs that must not be missing or skipped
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

# Succeeds only when the ref has moved past the commit this run tests.
run_is_superseded() {
  local head="${BRANCH_HEAD_SHA:-}"
  if [ -z "${RUN_SHA:-}" ] || [ -z "${HEAD_REF:-}" ]; then
    echo "RUN_SHA or HEAD_REF is unset, so the gate cannot tell whether a newer commit superseded this run."
    return 1
  fi
  if [ -z "$head" ]; then
    # Retried (issue #3552): a transient fault would otherwise fail the gate closed.
    local listing
    if ! listing="$(node "$(dirname "${BASH_SOURCE[0]}")/github-retry.mjs" git ls-remote "$git_remote" "$HEAD_REF" 2>/dev/null)"; then
      echo 'Remote head lookup failed. Supersession is unverified.'
      return 1
    fi
    head=${listing%%$'\t'*}
    if [[ ! $head =~ ^[0-9a-f]{40}$ || $listing != "$head"$'\t'"$HEAD_REF" ]]; then
      echo 'Expected exactly one matching remote head.'
      return 1
    fi
  fi
  trace "RUN_SHA=${RUN_SHA} HEAD_REF=${HEAD_REF} head=${head:-<unresolved>}"
  if [ -z "$head" ]; then
    echo "Could not resolve ${HEAD_REF}, so the gate cannot tell whether a newer commit superseded this run."
    return 1
  fi
  if [[ ! $head =~ ^[0-9a-f]{40}$ || ! $RUN_SHA =~ ^[0-9a-f]{40}$ || $head =~ ^0+$ || $RUN_SHA =~ ^0+$ ]]; then
    echo 'Cannot compare incomplete commit identities.'
    return 1
  fi
  echo "This run tests ${RUN_SHA}; ${HEAD_REF} is at ${head}."
  [ "$head" != "$RUN_SHA" ]
}

# Parse once and check the parser exit status before reading the groups.
# An empty context cannot prove success, even with no required jobs listed.
summary="$(node --input-type=module -e '
  const needs = JSON.parse(process.env.NEEDS_JSON);
  const validId = name => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name);
  if (!needs || typeof needs !== "object" || Array.isArray(needs) || !Object.keys(needs).length || !Object.keys(needs).every(validId)) {
    console.error("Invalid NEEDS_JSON: expected a nonempty map of job IDs to results");
    process.exit(1);
  }
  const failed = [], cancelled = [], unknown = [];
  for (const [name, job] of Object.entries(needs)) {
    const result = job?.result;
    if (result === "failure") failed.push(name);
    else if (result === "cancelled") cancelled.push(name);
    else if (result !== "success" && result !== "skipped") {
      const reason = result == null ? "no result" : typeof result === "string" && validId(result) ? result : "invalid result";
      unknown.push(name + " (" + reason + ")");
    }
  }
  const required = (process.env.REQUIRED_SUCCESS_JOBS ?? "").split(/\s+/).filter(Boolean);
  const missing = required.filter(name => !Object.hasOwn(needs, name) || needs[name]?.result === "skipped");
  for (const group of [failed, cancelled, unknown, missing]) console.log(group.join(", "));
')"
mapfile -t groups <<< "$summary"
failed="${groups[0]}"
cancelled="${groups[1]:-}"
unknown="${groups[2]:-}"
missing="${groups[3]:-}"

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

# Supersession can also skip downstream jobs. Never excuse a real failure.
if [ "$superseded" = "false" ] && [ -n "$missing" ]; then
  echo "::error::Missing or skipped required jobs: ${missing}"
  status=1
fi

if [ "$status" -eq 0 ]; then
  if [ "$superseded" = "false" ]; then
    echo "All required jobs succeeded or were legitimately skipped."
  elif [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo 'superseded=true' >> "$GITHUB_OUTPUT"
  fi
fi

exit "$status"
