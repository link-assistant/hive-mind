# Reviewing failure handling

Run `node scripts/failure-inventory.mjs --detail > /tmp/hive-paths.jsonl` on the candidate. Each line identifies a path, line number, category and fingerprint. Compare it to the previous revision and inspect the enclosing function or job. Include callback, cleanup, cancellation, persistence and user-visible outcomes in the review. The inventory deliberately omits command text and literals from the report.

The original failure-inventory.json records candidates for investigation. A match means the scanner found the same signals. It says nothing about correctness, runtime reachability or ownership. JavaScript control flow and package lock entries have structural checks. Text patterns in other languages can miss indirect calls or match comments.

For a new or changed finding, run `node scripts/failure-inventory.mjs --snapshot` to find its file digest. Add a decision in decisions.json using the digest before the first space, a reason explaining the behavior on failure, and the path of the regression test. Remove obsolete decisions when removing code. Leave the original inventory intact. Run the referenced tests and `node scripts/failure-inventory.mjs`.

For upstream workarounds, link the issue, identify the affected versions or environment, and specify a testable condition for removal. Verify the pinned version and the actual call site before retiring a workaround. Use localPolicy only for a genuine local decision or a false positive. The launcher investigation includes [start issue 313](https://github.com/link-foundation/start/issues/313). The [verification ledger](../../../dev/log/issues/4461/pulls/4462/verification.md) tracks unresolved evidence separately.

## Native schema decision

Run `experiments/issue-4461/stock-schema.mjs` with the pinned current executable, its version and the previous executable, in that order. The synthetic Responses provider runs on loopback, requires no credentials and waits for SQLite initialization during the first response. The post-exit checks require complete inventories. Each child has a 512 MiB data limit, 8 MiB stack and no core dump. A smaller allocation limit interrupted native startup before all stores were initialized in local trials.

The 0.164.0 fixture has six stores. Upgrading through the stock CLI to 0.180.0 adds the turn metadata store. The state database changes threads, adds session model IDs and four indexes. History changes two tables and adds three indexes. Only the upstream application performs those migrations. A resumed upgraded host must match the fresh profile exactly. An old task with incompatible history must retain its original fork for later reconciliation. Do not copy its rows into the migrated host by position. The workflow records both inventories and changed object names without row content. Compare both profiles, update fixtures and exercise resume before approving a future version.
