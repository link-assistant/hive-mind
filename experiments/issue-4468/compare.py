"""Join TAP observations by file and exact case name, reporting file-level failures."""
from collections import Counter
import json
from pathlib import Path
import sys

# The interpretations below are specific to e77820aea against d589a9c8e.
# Verify the source and assertion changes again before using a different pair.
reasons = {
    "antigravity-models-4274": "Stock CLI takes base model plus separate effort",
    "billing-limit-stop-2247": "Fixture now proves repository visibility and comment ID",
    "fix-dependabot-4061": "Observe closure after request",
    "fix-dependabot-merge-3413": "Paginate and reconcile an existing issue before creating one",
    "fix-dependabot-superseded-3863": "Recheck PR state and head across close, recreation and merge",
    "git-hosting-forks": "Match source branch and complete source repository",
    "git-hosting-pipelines": "Verify pipeline UUID and target on reads and writes",
    "github/operation-retry-3552": "Sync exports moved to operation-retry-sync. Retry reads, reconcile ambiguous pushes",
    "hive-manager-4110": "Check resume target and paged incident evidence",
    "issue-2408-oom-recovery-reporting": "Match warnings, receipts and logs to each attempt",
    "issue-2498-merged-pr-recovery": "Distinguish survived OOM and stop from kill. Verify edits and avoid duplicate diagnostics",
    "issue-2498-recovery-lifecycle": "Verify edit receipts and terminal outcomes, suppress duplicate GitHub heartbeats",
    "issue-2530-pause-resume": "Use identified tasks, authenticated controls and original edit receipts",
    "issue-2571-queue-telegram-edits": "Boolean edit success cannot verify chat, card and topic",
    "issue-2630-resume-startup": "Inspect immutable container identity before startup and cleanup",
    "issue-3785-codex-preflight-authority": "Dispose capability scopes before deleting the fixture tree",
    "issue-4087-single-session-failure-comment": "Verify posted comment content and identity",
    "issue-4091-stop-and-progress": "Require explicit execution progress after restart",
    "issue-4103-docker-launch": "Report the exit code for successful launcher discovery",
    "issue-4277-telegram-limits": "Queue and provider diagnostics moved to detailed limits",
    "issue-4317-auto-merge-eof": "Verify comment receipt and reconcile uncertain POST",
    "issue-4356-codex-sqlite": "Require removal and no remaining writer before retirement",
    "issue-4420-closed-issue-auto-merge": "Verify repository, branch, PR, issue and current check identities",
    "issue-4439-task-control": "Recheck exact session before stop and report the outcome",
    "issue-4439-telegram-links": "Verify issue relationships before publishing links",
    "network-retry-4373": "Retry reads separately from ambiguous message sends",
    "oom-recovery-4347": "Bind late log upload to the corresponding attempt and source log",
    "queue-work-accounting-4021": "Use detailed limits for work counts",
    "session-changes-3211": "Supply paginated review and comment arrays",
    "session-launch-observation-3209": "Require a verifiable original message edit",
    "session-no-changes-outcome-3215": "Exit 5 stays successful but alone cannot authorize removal. See candidate line 29",
    "session-own-pr-2891": "Supply open ready issues and explicit PR ownership",
    "telegram-rate-limit-governor": "Exercise current low priority budget and retry window",
}
manager = {
    33: "Verify exported log and backup before removal",
    262: "Confirm probe deletion by reading Saved Messages again",
    461: "Run resume through guarded launcher and retain forwarded arguments",
    479: "Report only unique identified launcher records",
    514: "Use verified launcher identity and idle family for recovery",
    599: "Reconcile paginated issue lookup and verify acceptance",
    638: "Supply complete paginated search before retrying an issue",
    672: "Verify published incident and comment content",
    759: "Report expanded task evidence without exposing logs",
    876: "Verify repository identity and visibility before staging",
    951: "Check approved repository, remote and visibility before publishing",
    1137: "Verify observed Telegram file and deletion receipts",
    1203: "Check reviewed stopped generation and final removal",
}


def read(*paths):
    result = {}
    for path in paths:
        counts = Counter()
        for line in Path(path).read_text().splitlines():
            row = json.loads(line)
            case = row["file"], row["name"]
            counts[case] += 1
            result[(*case, counts[case])] = (row["result"], row["line"])
    return result


def describe(case, release, overlay, candidate):
    filename, name, _ = case
    key = filename.removeprefix("tests/").removesuffix(".test.mjs")
    if "Router 503" in name:
        return "Socket filter blocks local server. Reran alone with loopback"
    if case not in release:
        if overlay.get(case, (None,))[0] == "fail":
            return reasons[key]
        return "Candidate addition"
    if case not in candidate and name.startswith("#4421 consecutive"):
        return "Split into shared and legacy UUID cases with the same prefix"
    if overlay.get(case, (None,))[0] != "pass":
        if key == "hive-manager-4095":
            return manager[release[case][1]]
        return reasons[key]
    return "Same named test passes" if case in candidate else "Check replacement"


if __name__ == "__main__":
    # Each argument is a comma-separated list of results in chronological
    # order. A focused rerun replaces only the exact cases it reported.
    columns = [read(*arg.split(",")) for arg in sys.argv[1:]]
    base, old, new = columns
    files = {"tests/" + path for path in Path(__file__).with_name("release-files.txt").read_text().splitlines()}
    for column in columns:
        observed = {case[0] for case in column}
        # Three wrappers register tests from shared probe modules.
        for file in observed.copy():
            if file.startswith("experiments/issue-3785/probe-"):
                observed.add("tests/issue-3785-" + file.split("probe-", 1)[1].removesuffix(".mjs") + ".test.mjs")
                observed.remove(file)
        assert observed == files, observed ^ files
        print(Counter(status for status, _ in column.values()), file=sys.stderr)
    print("test file", "name", "occurrence", "release", "overlay", "candidate", "review", sep="\t")
    for case in sorted(base.keys() | old.keys() | new.keys()):
        statuses = [("%s@%s" % column[case]) if case in column else "absent" for column in columns]
        reason = describe(case, *columns)
        print(*case, *statuses, reason, sep="\t")
