# Dependabot push CI follow-up

[Original investigation](../4459/README.md) and [deployment review](https://github.com/link-assistant/hive-mind/issues/4461) distinguish the last attempted merge from the last confirmed merge on each base. Cancelling once per batch can leave a different branch without a build. A lost response also makes a second POST unsafe.

| Requirement | Evidence |
| --- | --- |
| Cancel intermediate push runs promptly and leave the last successful merge per base covered | 713105111 uses the confirmed merge order, workflow, commit, branch and attempt. The tests cover two bases, late registration, unrelated events, incomplete inventories, required runs and denied reads or writes. Uncertain identity blocks cancellation. |
| Restore the preceding build if a later merge fails or is still queued | 713105111 follows cancellation through poll 16 and exercises a failed tail, later queue acceptance, lost response and rerun. Journal receipts protect against repeated mutations during competing and repeated passes. |
| Reconcile without another dependency pass | 713105111 checks outstanding work before solve, including a late cancellation. Restart and an empty next pass exercise the durable journal. An unavailable provider or missing permission leaves the result unverified. |

Reproduce with `node --test --test-concurrency=1 tests/fix-dependabot-ci-4457.test.mjs tests/fix-dependabot-superseded-3863.test.mjs`. Both files passed at 805e90e5a. The fixtures exercise real local storage with simulated GitHub responses. Live final builds on disposable writable bases remain unverified. No external PR was merged or workflow cancelled for this check.
