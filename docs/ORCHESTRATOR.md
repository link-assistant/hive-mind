# Solve orchestration

Use direct GitHub, GitLab and Bitbucket links in `solve`, `hive`, Telegram and X. See [Git hosting](GIT-HOSTING.md) for credentials, examples and provider differences.

Choose where to admit work. With no flags the Telegram bot owns its existing queue and the CLI runs locally. For a single command, add `--use-orchestrator` to `/solve`, a tool alias such as `/codex`, `/merge --auto-resolve`, `/fix` or `/hive`. Only a configured operator can set the destination host. Chat users can select the automatic local service.

## Run a server

```sh
orchestrator --api-hostname 127.0.0.1 --api-port 8080 --verbose
```

In a second terminal, submit a task and inspect its queue.

```sh
solve https://github.com/owner/repo/issues/123 --tool codex --use-orchestrator 127.0.0.1:8080
curl -H 'Accept: text/lino' http://127.0.0.1:8080/api/latest/solve/queue
```

A successful submission returns a task ID. A failed submission never falls back to local execution. The worker runs `solve` with the submitted arguments, without the routing flags. Queue entries and operational commands live in memory. Drain work before restarting or replacing the server. Keep long-lived servers under a supervisor.

The server can run commands with the worker's credentials. Restrict access to trusted operators. Set the same private `HIVE_ORCHESTRATOR_TOKEN` on the server and its clients. Binding outside loopback requires a token. Use a private network and TLS proxy for remote deployments. Clients accept an HTTPS URL. Keep credentials out of the URL. The health probe is public.

## Select the container layout

| Root process       | How to select it                                                             | Telegram queue behavior                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegram (default) | Leave `HIVE_MIND_MASTER` unset or set it to `telegram`                       | Ordinary commands use the local queue. A bare `--use-orchestrator` starts a sidecar on demand. `/limits` and `/queue` combine local and live sidecar work without starting a container. |
| Orchestrator       | Set `HIVE_MIND_MASTER=orchestrator` in the manager's Docker environment file | The API starts a Telegram sidecar with `--use-orchestrator HOST:PORT`. It submits all supported commands, shows the server queue and skips restoring or saving its own solve queue.     |

Use the [manager](deployment/hive-manager.md) with a private environment file containing the bot token and chat allowlist. Add `--bot-config FILE` for a separate Telegram LINO file.

```sh
hive-manager deploy --variant dind --env-file ./telegram.env --dry-run apply
hive-manager deploy --variant dind --env-file ./telegram.env apply
```

To switch back, drain both queues, change the variable and repeat `apply`. For a direct Docker launch use `orchestrator --telegram-sidecar` as the container command. The manager respects explicit startup commands. Either sidecar needs a Docker daemon. Use DinD or a [host socket](DOCKER.md) on a trusted host. Both layouts share the root network namespace without publishing a host port. Telegram has a separate writable mount at `~/.hive-mind/telegram-sidecar` on the root and receives its private config file read-only. The solver sidecar uses the configured task image and mounted provider data. Set `HIVE_ORCHESTRATOR_IMAGE` to override it with an image containing both commands.

The automatic service uses loopback port `8080` (`HIVE_ORCHESTRATOR_PORT`) and a private token in `~/.hive-mind/orchestrator.token`. After `HIVE_ORCHESTRATOR_IDLE_SECONDS` (default 60) without queued, executing or operational work it exits and Docker removes it. A manually started server stays up unless given `--idle-seconds N`. To use a persistent server from a separate machine run `hive-telegram-bot --use-orchestrator HOST:PORT` or set `TELEGRAM_USE_ORCHESTRATOR`.

## Hive scheduling

```sh
hive https://github.com/owner/repo --once --all-issues --max-issues 10 --use-orchestrator worker:8080
```

The CLI submits each selected solve to the service. In Telegram the API owns the Hive run by default. It runs the Hive scheduler in a worker thread with its own arguments, logging and exit handling. The scheduler retains issue selection, ordering, relation checks, polling and per-issue settings. A continuous monitor stays operational even while its solve queue is empty. Use `--once` for a finite run.

Choose `--orchestrator-mode` on `/hive` or set `TELEGRAM_ORCHESTRATOR_MODE` on the bot.

- `paced` (default) allows one pending solve per Hive run. Once it starts, another can enter within the configured concurrency. Hive waits for solve exit codes.
- `bulk` submits eligible work as fast as the service accepts it. The Hive submission result reports admission. Inspect individual solves for execution results.
- `cli` launches the Hive CLI as a separate process on the server with paced submission.

`/fix` generates its issue and respects CI wait and `--no-solve` settings before handing off to the same API. A command in the remote queue gets a task ID. Use `/queue` to follow it.

## LINO API and balancing

The [LINO REST API](https://github.com/link-foundation/lino-rest-api) package handles serialization, negotiation and errors. Clients default to `/api/latest`. Both `/api/latest` and `/api/v0` expose the following routes.

| Method and path       | Result                                                                              |
| --------------------- | ----------------------------------------------------------------------------------- |
| `POST /solve/enqueue` | Accept a solve argv array, or `issueUrl` with optional `tool` and `args`            |
| `POST /hive/enqueue`  | Start an operational Hive run with `args` and optional `mode`                       |
| `POST /fix/enqueue`   | Run a fix workflow with `args`                                                      |
| `GET /solve/queue`    | Pending, running, completed and failed tasks, queue counts and operational commands |
| `GET /solve/limits`   | Formatted resource limits and queue counts for a secondary bot                      |
| `GET /solve/task/:id` | Task status and exit code while retained                                            |

```sh
curl -H 'Content-Type: text/lino' -H 'Accept: text/lino' \
  --data '(
  issueUrl "https://github.com/owner/repo/issues/123"
  tool "codex"
)' \
  http://127.0.0.1:8080/api/v0/solve/enqueue
```

Use `GET /health` outside the version prefix. Supply `Authorization: Bearer TOKEN` when authentication is enabled.

```sh
orchestrator --upstream first:8080 --upstream second:8080
```

The balancer queries reachable peers and selects the smallest pending plus running count for each solve. Configure `HIVE_ORCHESTRATOR_UPSTREAM_TOKEN` when the peers use a separate shared token. Avoid cycles. Missing peers are skipped and a fully unavailable pool returns HTTP 503. The balancer does not retry an uncertain submission. Check the queue before resubmitting. Execution nodes share the bot's tool-specific queues, resource checks and provider limits.
