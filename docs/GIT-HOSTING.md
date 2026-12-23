# Git hosting

Choose the repository by its HTTPS URL. The same worker can handle GitHub.com, GitLab.com and Bitbucket Cloud. The host comes from the validated target, so two projects called `team/repo` on different services stay separate. Shorthand such as `team/repo` still selects GitHub.

## Try a direct link

Replace the example paths and numbers with ones you can read. A dry run may read the host and clone a repository. It skips publishing changes and starting the AI agent.

```sh
solve https://gitlab.com/group/subgroup/project/-/issues/13 --dry-run
solve https://gitlab.com/group/subgroup/project/-/merge_requests/8 --dry-run
solve https://bitbucket.org/workspace/project/pull-requests/8 --dry-run
solve https://bitbucket.org/workspace/project/issues/13 --dry-run
hive https://gitlab.com/group/subgroup/project --all-issues --once --dry-run
hive https://bitbucket.org/workspace/project --all-issues --once --dry-run
```

Use `solve` for an issue, a pull or merge request, or a combined repository task. GitLab work item links use the issue workflow. `hive` monitors open issues in a repository or account. An issue or pull request **list** URL selects its repository, just as on GitHub.

In Telegram, send `/solve https://gitlab.com/group/project/-/issues/13` or `/merge https://bitbucket.org/workspace/project/pull-requests/8`. The same links work with tool aliases such as `/codex`. Use a repository link for `/hive`, `/fix` and `/organize`. Chat permissions still apply.

On X, send one expanded HTTPS issue or review link, for example `@BotName solve https://gitlab.com/group/project/-/merge_requests/8`. Set `X_ALLOWED_REPOS=team/repo,gitlab.com/group/project,bitbucket.org/workspace/*` to restrict access. An unqualified entry grants access only to GitHub. A wildcard covers repositories directly under the specified namespace. The [X bot](X-BOT.md) submits the canonical URL to the [orchestrator](ORCHESTRATOR.md).

## Authentication

Configure credentials on the process that makes the request, including the worker when using the orchestrator. Install Git, Node.js and `jq` for the command adapter's JSON filters. Use private environment settings and grant only the read and write permissions used by your workflow.

| Host            | Preferred transport               | Direct API credentials                                                                                         |
| --------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| GitHub.com      | `gh` with `gh auth login`         | `GH_TOKEN` or `GITHUB_TOKEN`                                                                                   |
| GitLab.com      | `glab api` with `glab auth login` | `GITLAB_TOKEN`, `GLAB_TOKEN` or `GITLAB_ACCESS_TOKEN`                                                          |
| Bitbucket Cloud | REST API 2.0                      | `BITBUCKET_EMAIL` with `BITBUCKET_API_TOKEN` for Basic auth, or `BITBUCKET_ACCESS_TOKEN` alone for Bearer auth |

To create and find forks in a specific Bitbucket workspace, set `BITBUCKET_FORK_WORKSPACE` to its slug. The worker checks write access to the source repository separately and syncs a workspace fork’s default branch locally. For GitLab, `--prefix-fork-name-with-owner-name` joins group and subgroup names with hyphens. On both services the worker stops if it cannot verify a fork’s parent. It leaves unrelated repositories intact.

For a missing command or unsupported CLI option, the adapter can use the host's HTTP API. Supply the corresponding environment token for this path. A remote rejection or an uncertain write result is never a reason to repeat the write on a second transport. Git clone, fetch and push use Git with an ephemeral host-scoped credential header. The API origin is fixed for each host. Custom server URLs are outside this allowlist.

The local orchestrator and Telegram sidecar can serve multiple hosts. The orchestrator passes only the selected host's token variables to each worker. Docker tasks receive those variables by name. When available, the host's `glab` login supplies a GitLab token to images without `glab`.

Set `HIVE_MIND_HOSTING_DEBUG=1` to trace the adapter's host, method and choice of transport on stderr. Tracing is off by default. It excludes request bodies and credentials.

### Router credentials for Docker

Set `HIVE_MIND_ROUTER_HOSTING_FILE` on the launcher to the absolute path of a private JSON file outside the checkout and all task mounts. Use exact host and project paths, including subgroups. An account task needs its own host/account entry. A missing or invalid entry stops the launch before a lease is issued.

```json
{
  "gitlab.com/group/subgroup/project": { "GITLAB_TOKEN": "<project-token>" },
  "bitbucket.org/workspace/project": { "BITBUCKET_EMAIL": "bot@example.invalid", "BITBUCKET_API_TOKEN": "<bot-token>" }
}
```

With `--use-router`, the worker receives the matching hosting credential by environment name. Git and the hosting API use it directly. The router audits model requests only. Its local lease excludes GitHub repositories. For an external router, add a separate model-only `HIVE_MIND_ROUTER_TOKEN` without GitHub access to each entry.

The file selects credentials. The host enforces permissions and expiration. Use a short-lived GitLab project token or a dedicated bot with access limited to the intended projects. For Bitbucket operations that check account permissions, use a bot API token and email. Configure branch protection and rotate tokens on the host. Ending the model lease does not revoke a hosting token.

## Differences between services

- GitLab paths can include subgroups. Issue and merge request links use project-local numbers. Hierarchy operations use work item IDs. GitLab pipelines and Bitbucket pipelines supply CI state. An unknown or blocked mergeability check does not count as a clean merge.
- GitLab retries failed or canceled jobs in the original pipeline. Bitbucket starts a new pipeline on the original commit and preserves the pull request target. A request to retry only failed jobs on Bitbucket returns an error to avoid repeating successful steps. Both hosts use their native stop operation for cancellation.
- GitLab labels and issue board lists select work. In `hive --project-mode` set `--project-number` to the board ID, `--project-owner` to its namespace and `--project-status` to a list label. For Bitbucket use the repository's milestone ID, workspace and label. GitHub keeps its Projects workflow.
- Bitbucket issue workflows require a repository with an accessible issue tracker. A workspace without that API can still process pull requests directly. The organizer uses issue components and kinds. Split tasks use reciprocal references in the descriptions.
- Bitbucket has no native pull request labels. For label-based queues the worker reads a single comment owned by the authenticated account, such as `Hive Mind labels: ["ready"]`. Only that account's UUID can authorize the label. A matching description, another user's comment or a component called `ready` cannot authorize merging. Use the same account to set and read the label.
- A log published on GitLab or Bitbucket goes to a snippet on that host. Inline snippet uploads are limited to 1 MiB after sanitizing. Larger logs use the existing attachment fallback. Keep private repository details out of public logs.
- For GitLab and Bitbucket, a comment owned by the worker records which sub-issue links it repaired. If someone removes a repaired link, the worker leaves it out on the next run.

## Implementation and tests

The entry points live in `src/cli`. Reusable command code lives in `src/lib/cli` and agent integrations in `src/lib/agents`. The old top-level command paths forward to the entry points.

New callers can import `parseUrl`, `getProvider` and `getProviderForUrl` from `src/lib/git-hosting/index.mjs`. Validate the parsed target before invoking a method. Use `withTarget` from `context.mjs` around asynchronous bot work. Older workflows still construct GitHub CLI arguments and use the shared runner to translate them. That adapter implements the operations used by Hive Mind. It is not a general shell or a translator for arbitrary GitHub GraphQL queries.

To inspect an issue or review from a source checkout, run this read-only example. The `--anonymous` option skips credentials and the CLI. Use `--api-only` to keep environment credentials, or omit both flags to prefer the CLI.

```sh
node examples/git-hosting-read.mjs https://gitlab.com/gitlab-org/gitlab/-/work_items/1 --anonymous
```

```sh
node tests/test-git-hosting-providers.mjs
node --test --test-concurrency=1 tests/test-git-hosting-workflows.mjs tests/git-hosting-*.test.mjs
node --test --test-name-pattern='direct link' tests/solve-dry-run-4161.test.mjs
```

The tests use injected transports, a local Git repository and CLI fixtures. They require no write access to a hosted repository.
