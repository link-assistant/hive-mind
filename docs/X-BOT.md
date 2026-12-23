# Experimental X bot (Proof of Concept)

Use direct GitHub, GitLab and Bitbucket links in `solve`, `hive`, Telegram and X. See [Git hosting](GIT-HOSTING.md) for credentials, examples and provider differences. Include the host in `X_ALLOWED_REPOS` for GitLab and Bitbucket. Bare repository names apply only to GitHub.

Send `@BotName solve https://github.com/owner/repo/issues/123` or `@BotName solve https://github.com/owner/repo/pull/456`. Use the bot's handle and one HTTPS link. The bot reads the matching expanded URL from X, removes the query and fragment, and submits just the URL to the [orchestrator](ORCHESTRATOR.md). It ignores other mentions, extra arguments, its own posts and requests from the same user within an hour.

## Try it

Use a private `.env` file or equivalent `.lenv` entries. Quote addresses in LINO, for example `X_USE_ORCHESTRATOR: "worker:8080"`. Supply the numeric user ID and handle of the account that owns the OAuth 2.0 user access token. Grant tweet.read, users.read and tweet.write and replace the token before it expires. An app-only bearer token cannot post replies.

```dotenv
X_BOT_ENABLED=true
X_BOT_ID=123456789
X_BOT_USERNAME=BotName
X_ACCESS_TOKEN=replace-with-user-token
X_ALLOWED_USERS=123,456
X_ALLOWED_REPOS=owner/repo,another-owner/*,gitlab.com/group/project,bitbucket.org/workspace/*
X_USE_ORCHESTRATOR=127.0.0.1:8080
X_POLL_INTERVAL=60
```

**Restrict both lists before going live.** An omitted or empty list permits all values in that category. Users are numeric X account IDs. Repositories are case-insensitive. Public callers can spend credits and start tasks with the worker's privileges. Protect the API with a shared `HIVE_ORCHESTRATOR_TOKEN` and use HTTPS for remote connections.

```sh
hive-x-bot --check-config
hive-x-bot --dry-run --poll-interval 60
```

Send a mention after startup. Dry runs read X and can incur read charges. They log matches and preview success replies in a separate state file without queueing work or posting. Stop the preview, start the orchestrator and run `hive-x-bot --use-orchestrator 127.0.0.1:8080`. CLI flags override the endpoint and polling interval.

## Deploy alongside Telegram

Add the variables to the manager's private Docker environment file with the usual Telegram settings. For a remote orchestrator set `X_USE_ORCHESTRATOR` to its address. For local DinD, omit that variable to use the on-demand orchestrator with Telegram as primary. Keep `HIVE_ORCHESTRATOR_IDLE_SECONDS` longer than the poll interval so final statuses remain available. With `HIVE_MIND_MASTER=orchestrator` the X client connects to the root API and shares its token. Set `X_DRY_RUN=true` to preview.

```sh
hive-manager deploy --variant dind --env-file ./bots.env --dry-run apply
hive-manager deploy --variant dind --env-file ./bots.env apply
hive-manager deploy logs --follow
```

Look for `[x-bot]` startup, queue, reply and error messages. The root container restarts the X process independently. Custom startup commands and setup mode bypass this integration. Set `X_BOT_ENABLED=false` and reapply to disable it.

## State and delivery

The only X read is the account's [mentions timeline](https://docs.x.com/x-api/users/get-mentions) with `since_id` and `tweet.fields=entities,author_id`. There are no user expansions, profile lookups or redirect requests. The first cursor starts at launch time. Set `X_SINCE_ID` to an earlier post ID before the first run to include newer mentions from existing history.

Run one poller per account and keep its SQLite file in `HIVE_MIND_STATE_DIR` (default `~/.hive-mind/state`, mounted by the manager). It stores the cursor, cooldowns and accepted task IDs. Drain tasks before restarting the orchestrator because its queue is in memory. An expired or missing task cannot provide a terminal status.

Only a completed, failed or cancelled task triggers a [reply](https://docs.x.com/x-api/posts/create-post). The text is fixed and contains no links. The bot records a mention before submission and consumes a pending task before posting. An interruption or unconfirmed write can lose a submission or reply. It will not replay an uncertain write and risk charging twice.
