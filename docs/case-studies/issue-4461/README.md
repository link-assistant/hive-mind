# Reviewing failure handling

Run `node scripts/failure-inventory.mjs --detail > /tmp/hive-paths.jsonl` on the candidate. Each line identifies a path, line number, category and fingerprint. Compare it to the previous revision and inspect the enclosing function or job. Include callback, cleanup, cancellation, persistence and user-visible outcomes in the review. The inventory deliberately omits command text and literals from the report.

The original failure-inventory.json records candidates for investigation. A match means the scanner found the same signals. It says nothing about correctness, runtime reachability or ownership. JavaScript control flow and package lock entries have structural checks. Text patterns in other languages can miss indirect calls or match comments.

For a new or changed finding, run `node scripts/failure-inventory.mjs --snapshot` to find its file digest. Add a decision in decisions.json using the digest before the first space, a reason explaining the behavior on failure, and the path of the regression test. Remove obsolete decisions when removing code. Leave the original inventory intact. Run the referenced tests and `node scripts/failure-inventory.mjs`.

For upstream workarounds, link the issue, identify the affected versions or environment, and specify a testable condition for removal. Verify the pinned version and the actual call site before retiring a workaround. Use localPolicy only for a genuine local decision or a false positive. The launcher investigation includes [start issue 313](https://github.com/link-foundation/start/issues/313). The [verification ledger](../../../dev/log/issues/4461/pulls/4462/verification.md) tracks unresolved evidence separately.
