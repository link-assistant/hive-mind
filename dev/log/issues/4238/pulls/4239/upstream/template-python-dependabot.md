The template has a catch-all GitHub Actions Dependabot group. An open group PR can prevent newly outdated Actions from appearing in an update even while scheduled Dependabot jobs pass. The [pinned configuration](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/blob/e387d20da71be0d11b4d6865a62541e521daa1f8/.github/dependabot.yml) and [group PR #185](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/pull/185) establish the applicable setup. The template's open PR is evidence of that setup. The incident with a confirmed stale blocked group occurred in [Hive Mind](https://github.com/link-assistant/hive-mind/actions/runs/47575753997).

## Reproduction

1. In a sandbox fork with the template's Actions group, pin two independently updated Actions in a workflow. Let Dependabot open a group PR for the first Action and leave it open.
2. Make the second Action eligible for a newer version and wait for its configured cooldown. Run the updater on the same base branch.
3. Compare the group PR diff with the current versions and both updater logs. An open group defers creation, and the recreation job may only check the dependencies already recorded in the PR. The expected outcome is a refreshed group diff or an explicit blocked status.

## Workaround and suggested change

Merge a current group PR or close a superseded one and let Dependabot open a replacement. Remove the catch-all Actions group where individual update PRs are practical, or use smaller groups with independent update cadence. Keep the health check read-only and use it to identify stale or repeated rebase states when retaining grouping. The backend refresh behavior is tracked in [dependabot/dependabot-core#16791](https://github.com/dependabot/dependabot-core/issues/16791). The [public Hive Mind evidence](https://github.com/dependabot/dependabot-core/issues/16791#issuecomment-7460620339) includes scheduler and health links.
