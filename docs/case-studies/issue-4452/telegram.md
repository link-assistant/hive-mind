# Telegram recovery and deployment

## Incident and replay

At 15:25 UTC on December 28 a bare Codex command for issue 4457 reportedly received no acknowledgement. The two membership probes at 15:25:33.150 and 15:25:55.129 UTC timed out around an independent queue reply accepted at 15:25:48.762. The old logs lack an update ID for either timeout. Timing is consistent with the reproduced router failure. It cannot establish the number of affected updates or their content.

Use `bash scripts/check-network-recovery.sh`. The membership fixture feeds the exact historical text exclusively to a simulated handler. The old router returned silently when membership was unknown. The new router defers the command, checks access before acknowledging it and rechecks access and ownership on recovery. An edit cancels pending admission. Confirmed peer presence requires explicit addressing. Compare the routing attempt, retry deadline, queue, session, execution and delivery records in manager health. The other incident uses installed Telegraf in `experiments/issue-4452-telegraf-replay.mjs`. A failed progress write cannot consume the result. An early successful poll while the startup scan was running used to lose the wake-up.

Use only synthetic targets in deployment tests. Never submit the historical auto-merge command. The Bot API cannot enumerate every ordinary group member. Different bot identities on independent stores cannot guarantee exclusive ownership against an undiscoverable peer. Configure peers and use an explicit bot mention where ownership matters.

## Upgrade and inspection

Hive Mind installs the journal by default on normal bot startup. The dry run performs no intake. An embedding application may explicitly omit `installIntake` for legacy operation without recovery. Stop the old poller, back up the private state directory while stopped and use the same directory, bot identity and transport on restart. Preserve SQLite journal files together. New tables are additive. The original receipts and pending replies remain authoritative. Do not import log text as commands, drop pending updates, clear the database or start an older writer against an upgraded store.

Use a local filesystem with reliable SQLite locks, owner-only access and encrypted storage. Receipts include private replay data. The database requires mode 0600 and fails closed on unsafe ownership or links. The default resolved receipt retention is seven days. Embedders can set `retentionDays` to an integer of at least two. Unresolved records can outlive this limit. Keep enough space for original payloads and pending attachments. A single upload is bounded to 50 MiB and spooled in chunks. A completed operation drops its saved payload. Backups and freed SQLite pages still need protection.

`node src/cli/telegram-intake.mjs --health` reads the store without a bot credential. Check the last successful poll, disconnect, blind interval, pending commands and events, oldest receipt, delivery attempts, blocked or uncertain responses and acknowledgement counts. Exit status is nonzero for missing or stale polling, a disconnect or a recorded gap. Use this polling check only for polling deployments. Alert after two minutes, well before the Bot API retention boundary. Inspect the same receipt summary in hive-manager. The scope number is a local report reference. Counts and local cursors can establish pending work. An empty poll or a jump in IDs cannot establish complete coverage. The report keeps unverifiable historical intervals visible even after partial recovery.

Run the bot with its private store to reconcile on startup, reconnect and every five seconds. One worker claims each due item. An accepted edit or a matching unchanged response confirms a known card. A direct send that lost its response stays uncertain. Verify the actual reply with the authorized recipient before considering a duplicate. Generic interrupted handlers require evidence of external effects before resumption. Never erase a claim to force a retry. `HIVE_MIND_NETWORK_DEBUG=1` enables sanitized transition diagnostics.

## Minimal bot and independent capture

From a checkout with dependencies installed, provision a dedicated test bot through `TELEGRAM_BOT_TOKEN`, its approved private chat through `TELEGRAM_EXAMPLE_CHAT`, and a private absolute directory through `HIVE_MIND_STATE_DIR`. Keep credentials in a secret manager. Select one mode.

- Run `node examples/issue-4452-telegram.mjs poll`. Send /hello and /confirm. The button accepts the original sender in the original chat. Two reminder edits precede escalation. Telegram acceptance, recipient delivery, read status and explicit acknowledgement are independent. No read marker is sent.
- For webhook delivery, supply `TELEGRAM_WEBHOOK_SECRET` and run `node examples/issue-4452-telegram.mjs webhook`. Terminate HTTPS at a trusted ingress to loopback port 8080, limit request size and register /updates with the same secret token. Forward the secret header. A valid request is persisted before HTTP success. Mandatory replies make separate requests. Disable webhook delivery before returning to polling.
- For independent polling, run the following programs as separate supervised services under the same restricted UID and shared local volume. The second receiver can take over after a 75-second lease. A late response from the previous owner cannot advance the cursor. The receiver never launches a solver.

```sh
# Receiver A
node src/cli/telegram-intake.mjs
# Receiver B in another service
node src/cli/telegram-intake.mjs
# Consumer in a third service
node examples/issue-4452-telegram.mjs buffered
```

For Hive Mind use `HIVE_MIND_TELEGRAM_BUFFERED_INTAKE=1` on the normal consumer with the same token and directory. Keep a single application consumer. Stop only the example consumer, send /hello, check polling health and restart the consumer. The offline tests advance a simulated clock by 25 and 96 hours, then repeat with every receiver down. Same-host replicas cover process loss. Host or volume failure needs an independent archive. SQLite on an arbitrary network share is unsupported.

The independent receiver keeps only the recognized action and provider for /auth, along with the routing metadata needed for authorization. Unknown input becomes a usage request. Commands addressed to a different bot, forwards and replies cannot become login requests. The handler checks private chat and current operator access before calling the provider. Keep device codes and credential-bearing output out of replay storage.

## Trusted history

An opt-in archive supplies original Bot API updates. The receiver never assumes a user identity. Set `HIVE_MIND_TELEGRAM_ARCHIVE` to a protected directory, `HIVE_MIND_TELEGRAM_ARCHIVE_CONSENT=1`, `HIVE_MIND_TELEGRAM_ARCHIVE_SCOPES` to a comma-separated allowlist of numeric bot_chat_topic tuples (topic zero outside forums), and `HIVE_MIND_TELEGRAM_ARCHIVE_KEY_FILE` to an owner-only file containing at least 32 independent random bytes. The key grants replay authority. Never use a bot token for it.

A trusted producer must verify current access, original identity, current revision and absence of previous effects. Publish an owner-only file named bot_chat_topic_after.json by atomic rename. Include a page and a lowercase hex HMAC-SHA256 over the UTF-8 bytes of JSON.stringify(page). The signed page contains numeric bot, chat, topic, after and checked (Unix milliseconds), and up to 100 ordered records. Each record includes the original update, current and authorized set to true, and priorEffect set to absent. Pages expire after five minutes. The test in issue-4452-traffic constructs the exact format and checks wrong credentials, edits, unknown effects, expired approval, restart and duplicate recovery.

The reader rotates through known scopes with a bounded page per scope. It requests IDs after the saved cursor plus earlier unresolved IDs. Application permissions still apply. It rejects updates predating the boundary, changes of identity and edited revisions. Empty pages leave coverage unknown. If neither Telegram nor an authorized archive retained a record, its contents cannot be recovered. A recovered record does not certify the rest of the interval.

### Independent evidence for a missing send response

Use `node src/cli/telegram-intake.mjs --receipts` in the protected state directory environment. It lists the method, service, part and operation digest for uncertain direct sends with a numeric destination. Keep the list private. A digest identifies the saved operation and checkpoint. It cannot prove that Telegram accepted the message.

An authorized archive producer with access to the protected journal can independently match an actual Telegram message to the bot, chat, topic, business account, reply target, exact content, attachments and part. Require unambiguous evidence for that specific attempt. Never match by text alone. If verified, publish `receipt-KEY.json` with the same permissions, scope, consent, signing and five-minute freshness requirements as a history page. Use the operation digest for KEY. The signed page contains key, bot, chat, topic, method, checked and messages. The last field is an ordered array of distinct positive Telegram message IDs, one per album item or one for a single send.

The recovery loop checks for these receipts on later verification attempts. It can resolve a command reply, a saved lookup, a completion or a media send without repeating the handler or the send. An embedder can instead supply a trusted readReceipt function that receives the request and abort signal and returns the verified IDs. A missing record, incomplete album, stale approval or failed check leaves acceptance uncertain. The archive cannot authorize another send or prove recipient delivery. Run the signed receipt case in `tests/issue-4452-traffic.test.mjs` for the producer format and rejection controls.

## Adapter capabilities

The contract follows [Anygram's initialized adapter interface](https://github.com/link-foundation/anygram/blob/cbda283c9711ecc96df60cb48b18b41586d27d50/src/adapters.js). The npm name anygram currently identifies a different project. No automatic download or credential discovery occurs. Applications supply an initialized adapter with a verified identity. The required CI gate enumerates the registry and rejects missing, skipped or pending tests.

| Boundary                                                                                   | Supported here                                                                                                                                                                   | Evidence and limits                                                                                                                                 |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegraf                                                                                   | Installed default, fenced polling, webhook, replay, command routing and verified replies                                                                                         | Real middleware and synthetic transport. Each context disables inline replies.                                                                      |
| Native Bot API, grammY, node-telegram-bot-api and Telegraf adapters                        | Pass a bot adapter to installIntake with botInfo initialized. The same adapter handles polling, replies and recovery.                                                            | Tests emulate the adapter's bot method. A transport change on an existing store is refused.                                                         |
| Native MTProto and @mtproto/core, GramJS, teleproto and mtcute                             | Bind an authorized account via store.account(accountId, adapter, readBack). Use enqueue(operation, parts), recover(signal), status(operation, part) and cancel(operation, part). | Mocked invoke contract for messages.sendMessage with a persisted random_id. Require a matching mapping, short sent result or independent read-back. |
| TDLib through tdl                                                                          | Account outbox with the TDLib sendMessage schema                                                                                                                                 | A temporary ID with pending sending state is insufficient. Supply evidence from the final update through readBack.                                  |
| Direct vendor SDK calls, extended methods, account history, session setup and read marking | Outside the Hive Mind bot middleware                                                                                                                                             | No automatic capture, identity switching or inferred read receipts.                                                                                 |

Use JSON-compatible account parameters and a stable operation ID for an ordered array of messages. The readBack hook must verify the account, destination and content and return confirmed with messageId, proven absent, or unknown. The application schedules account recovery. The bot application schedules its own reconciler automatically. Handler code may use ctx.operationId for external idempotency, ctx.noReply() to record a deliberate disposition, ctx.requestAcknowledgement(text) for receipt and replyPolicy to require a response for other events.

These contracts are local to Hive Mind. They do not ship an upstream Anygram release, implement native account update synchronization, provide a distributed database, or certify every SDK, direct API escape hatch, attachment type, crash point or live bot deployment. The authenticated deployment and upstream adoption portions of [Anygram 3](https://github.com/link-foundation/anygram/issues/3) remain unverified.
