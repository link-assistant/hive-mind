### Observed behavior

A multi-ecosystem pull request remained open with a rebase-in-progress banner for over two weeks after the group was replaced, even as the replacement groups ran. This differs from #16791 where a still-configured group defers new work. It may require handling in the hosted service.

### Reproduction and evidence

1. Use the [configuration before migration](https://github.com/link-assistant/hive-mind/blob/845882d4411d1f2ee3eda575bc07c08235185e14/.github/dependabot.yml) with the all-dependencies multi-ecosystem group. Allow an update such as [PR 4245](https://github.com/link-assistant/hive-mind/pull/4245) to open (December 7).
2. Leave the PR open and [replace the group with separate update entries](https://github.com/link-assistant/hive-mind/commit/be5620569e6b2253305f11148de4626e3f4a1f68) (December 8). Allow main to advance beyond the proposed versions.
3. Run updates again. The [December 22 npm job](https://github.com/link-assistant/hive-mind/actions/runs/51083608280) evaluated npm-dependencies. The old PR remained open and conflicted, still claiming a rebase was underway on December 23. Its proposed versions were already superseded.

### Workaround and possible fix

Manually review and close obsolete PRs after migrating groups. On successful configuration reconciliation, compare open bot-owned group identifiers with configured identifiers. For retired groups, clear pending rebase status and post a notice explaining the group no longer exists. Consider closing clearly superseded bot-only updates while preserving PRs with human changes. Test group removal separately from a temporary configuration parse failure or an active group rebase.
