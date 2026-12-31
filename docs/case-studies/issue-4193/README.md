# Admission during a hosting API reset

[Report](https://github.com/link-assistant/hive-mind/issues/4193) and [candidate](https://github.com/link-assistant/hive-mind/pull/4462).

**Reproduced.** Three issue-link checks in the deployment audit announced 14-minute waits. No original update or trace establishes which check delayed the reported command. On the candidate before 20bb89c83, remote validation, invitations, repository selection, blocker discovery and quota probes preceded the first queue reply. The queue could look idle during that wait. An independent synthetic reproduction exposed another failure even with a visible card.

| Synthetic time                 | Observation                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| 0                              | The command owns a handler lease. The queue has no ticket yet.                                                                        |
| After 120 seconds              | The watchdog can mark the handler outcome ambiguous. A new handler must never assume the original process stopped.                    |
| After a one-hour provider wait | The original handler tried to enqueue. The old update predicate rejected its receipt. The queue's consumer then lost the reservation. |
| With da44bd39c                 | The same lease can confirm admission. A different lease and an unverified previous launch both fail the reservation.                  |

All solve aliases now acknowledge before preflight. The same Telegram card carries the queue position or final refusal. Multi-link validation starts with a shared checking card and gives each admitted link a distinct reservation. An edit and a launch are independent outcomes.

[GitHub's guidance](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) describes Retry-After and the UTC reset epoch. Keep the shared GitHub operation policy and the direct-execution lint rule. Adding retries at the command layer could duplicate writes. Run the issue-4193-admission, issue-4461-intake, github/rate-limit and test-no-direct-gh-exec-rule checks under tests. The original provider responses and real Telegram delivery times are unavailable. The failure inventory still needs review for provider calls outside this path.
