# Interrupted repository setup in three Docker tasks

[Issue #4419](https://github.com/link-assistant/hive-mind/issues/4419) and its [follow-up](https://github.com/link-assistant/hive-mind/issues/4419#issuecomment-7935144067) cover three attempts on 2026-12-20. Each task exited with code 1 before its first model turn. All three manager records show zero OOM events and zero OOM kills. Manager retry counts describe the agent session. They do not count transfers inside repository setup.

## Evidence and timeline

Times are UTC. The [umbrella and comment](evidence/4419.txt) and three manager records below are snapshots from GitHub. The log files contain the public solver comments, including the complete attached log where one exists. Trailing whitespace was removed.

| Task and evidence | Sequence | What the evidence supports |
| --- | --- | --- |
| [#4405](https://github.com/link-assistant/hive-mind/issues/4405) · [record](evidence/4405.txt) · [net-probe PR 10](https://github.com/link-foundation/net-probe/pull/10#issuecomment-7879664472) · [comment](evidence/net-probe.log) | Started 03:21:04. Failure comment at 03:22:11. Finished 03:22:13. | The umbrella identifies a terminated GnuTLS handshake. The PR reports only repository setup failure and says the log upload failed. It advises repairing or deleting a fork. There is no evidence of a fork problem. |
| [#4404](https://github.com/link-assistant/hive-mind/issues/4404) · [record](evidence/4404.txt) · [lino-schema issue 1](https://github.com/link-foundation/lino-schema/issues/1) · [timeline](evidence/lino-schema.tsv) | Started 03:26:46. Finished 03:27:48. The next public event on the issue is PR 2 on December 21. | An empty workspace at setup failure is documented. There is no corresponding public terminal log. Neither the network mechanism nor a common outage with #4405 can be established. |
| [#4401](https://github.com/link-assistant/hive-mind/issues/4401) · [record](evidence/4401.txt) · [meta-language issue 240](https://github.com/link-foundation/meta-language/issues/240#issuecomment-7894150456) · [comment and log](evidence/meta-language.log) | Started 18:06:39. Solve 2.60.7 enabled authenticated transport at 18:07:27. Failure comment at 20:39:56. Finished 20:39:57. | Three truncated downloads. The failure text in the comment discarded the detailed terminal diagnosis. |

The manager issues have no comments or attached raw execution files. The later automated drafts for these issues concern different executions. The earlier successful net-probe session also predates this attempt. Neither supplies missing incident logs.

### Reconstructing the long clone

See [the three transfers](evidence/meta-language.log#L309-L340) and [the final report](evidence/meta-language.log#L342-L389).

| Attempt | Start | Failure | Missing body bytes | Next wait |
| --- | --- | --- | ---: | --- |
| 1 | 18:07:27 | 18:35:29 | 24,176 | 2 s |
| 2 | 18:35:31 | 19:37:51 | 7,388 | 4 s |
| 3 | 19:37:55 | 20:39:55 | 1,043 | Exit |

The first response stopped with curl 56 and GnuTLS receive error −110. [libcurl documents code 56 as a receive failure](https://curl.se/libcurl/c/libcurl-errors.html). Git saw a short response, lost its sideband stream, reached early EOF and could not finish indexing the pack. The final index-pack message is consistent with the earlier interruption. The log cannot identify which peer, proxy or link terminated the stream. The later transfers show the same short-body and pack symptoms. A smaller shortfall does not prove that the retries resumed the preceding download.

Only six seconds were spent in backoff. A three-attempt loop abandoned the task after about 2 h 32 min of transfers. Its inner one-attempt GitHub wrapper logged its own exhaustion. The outer loop passed a generic string to the exit handler. Both the upload and fallback report used that string. Repeating three more times, forcing HTTP/1.1 or changing history depth would offer no predictable outage window. Disabling TLS verification would also compromise authentication.

## Requirements, decisions and verification

| Requirement | Cause and implementation | Regression evidence |
| --- | --- | --- |
| Recover from handshake, EOF and index-pack interruptions during clone and fetch | Classify both streams and nested errors. The shared GitHub driver handles ordinary fetches. The clone owner controls retries so it can move any incomplete tree first. GitHub rate-limit waits keep their specific policy. | [Repository tests](../../../../../../tests/repository-network-4419.test.mjs) cover all three strings independently, mixed streams, a local Git clone through the production command wrapper, recovery after the previous attempt limits, several hours per attempt and terminal errors. |
| Wait up to a configurable day wherever a connection fails | Start the retry window before the transfer, charge elapsed time, limit exponential waits and decline a delay that leaves no time for another attempt. The Docker launcher forwards settings. Reads and safe pre-connection retries share this policy across Git, gh, HTTP, bootstrap, package installation and Telegram. Tool sessions and their connection checks use the network budget on transport failures. Each check revalidates credentials before launching. | [Window tests](../../../../../../tests/network-window-4419.test.mjs) exercise configuration, Docker arguments, cancellation, late success and separation from provider overload. [HTTP tests](../../../../../../tests/network-retry-4373.test.mjs) cover mirror failover, response loss and write safety. |
| Preserve the cause in failure reports | Collect bounded, credential-sanitized evidence before cleanup. Pass it through the exit handler, including when a fetch fails before checkout. Keep multiline details out of the generic first-line formatter. Offer network guidance. Manager grouping uses fixed diagnostic names to avoid exposing command output. | Repository tests inspect issue and PR bodies, attachment parameters, failed uploads, token redaction and the manager signature. |
| Keep empty and partial checkouts out of recovery | Git can discover an ancestor. Validate the target root and commit. Support a genuine empty remote for initialization. Check reused working directories before syncing. Register a cleanup path only after successful setup. Independently guard critical recovery against missing or unborn checkouts. | Regression tests use a real nested directory, an unborn local checkout, a confirmed empty remote and a remote with history. [Recovery tests](../../../../../../tests/failure-auto-commit-direct-to-pr-branch-4252.test.mjs) exercise valid dirty and clean unpublished work. |
| Keep files across retries and final failure | [Git clone requires an empty existing destination](https://git-scm.com/docs/git-clone). Move nonempty results into private sibling directories, log their paths and stop if preservation fails. Refuse occupied or symbolic link destinations. | Tests read back separate files from each failed attempt and check that pre-existing work remains untouched. |
| Limit scope and keep one review | Keep authentication repair, empty repository initialization, ordinary HTTP responses, application errors and rate limiting on their specific paths. Address the umbrella and three tasks in [PR 4422](https://github.com/link-assistant/hive-mind/pull/4422). | [Clone tests](../../../../../../tests/network-clone-4335.test.mjs) and [anonymous Git tests](../../../../../../tests/anonymous-clone-auth-2192.test.mjs) exercise neighboring behavior. |

[Git rev-parse](https://git-scm.com/docs/git-rev-parse) provides the root, path prefix and commit verification without a full object scan. [p-retry](https://github.com/sindresorhus/p-retry) offers time and delay limits. Extending the repository's [Git wrapper](https://github.com/link-assistant/hive-mind/pull/4338) and [network clients](https://github.com/link-assistant/hive-mind/pull/4378) keeps pre-install scripts dependency-free and preserves synchronous callers, resolved command failures and abort signals. [Existing recovery](https://github.com/link-assistant/hive-mind/pull/4381) still inspects unpublished commits in valid worktrees.

## Operating and reproducing the fix

- Set `HIVE_MIND_NETWORK_RETRY_BUDGET_MS` to change the 86,400,000 ms transport window. Zero permits the initial request only. `HIVE_MIND_NETWORK_RETRY_MAX_DELAY_MS` changes the 300,000 ms cap on shared waits. Git clone starts at 2 s and doubles. Tool sessions retain their own backoff settings unless a network cap is supplied.
- Explicit attempt limits, cancellation, task deadlines and shorter caller timeouts still apply. The window bounds new retries. It does not kill a transfer already in flight.
- Enable `--verbose` for checkout validation, attempt number, failure type, remaining budget and partial state. `HIVE_MIND_NETWORK_DEBUG=1` enables network client tracing. Both are off by default. Keep the task log to locate saved checkouts under `<destination>.partial-*/checkout`. Inspect them separately before removing anything. Local files depend on the lifetime of the task filesystem.
- Run `node --test --test-concurrency=1 tests/repository-network-4419.test.mjs tests/network-window-4419.test.mjs`. These tests use injected transfers, clocks, temporary local Git repositories and simulated notification targets. The original implementation stopped at attempt three, discarded partial files and accepted a parent repository. The tests require later success, recoverable files and rejection of the invalid workspace.

The reproducible defects are in Hive Mind's retry, workspace and notification handling. No evidence identifies a reproducible defect in the target projects, Git, curl or GitHub. An upstream issue would need independent reproduction with a known endpoint and sanitized transfer evidence. No external incident was attributed to those projects.
