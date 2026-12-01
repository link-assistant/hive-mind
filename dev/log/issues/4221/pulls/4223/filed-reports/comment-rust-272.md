The same fix also closes a push-side **false negative** that the template currently has. Found while auditing link-assistant/hive-mind for link-assistant/hive-mind#4221.

`scripts/detect-code-changes.rs:131-137` compares only `HEAD^1..HEAD` on every non-PR event. `lint`, `test` and `build` (`release.yml:441-455`, `:541+`) and `validate-docs` (`:118-134`) are gated on that diff, and the pipeline gate treats `skipped` as success.

**Reproduction** (disposable fork):

1. Push a commit to `main` that breaks `cargo fmt --check` (for example, add `fn  x(){}` to `src/lib.rs`). `Lint and Format Check` fails and the run is red.
2. Push a second commit that only edits `README.md`.
3. `Detect Changes` logs `Comparing HEAD^1 to HEAD`, `any-code-changed=false`, so lint and test are skipped. `Pipeline Status` passes, and the latest run on `main` is green while `src/lib.rs` is still unformatted.

hive-mind hit exactly this with its docs check: red run 46252942610, then green run 46260380569 while README was still broken.

**Workaround:** after a red main run, re-run that run or use `workflow_dispatch` rather than pushing on top of it.

**Suggested fix:** apply the verified range to `push` as well as `pull_request`:

- diff `before..after`;
- keep that range only when `before` has a successful push run of `release.yml`;
- otherwise widen it to the newest ancestor with one (`GET /repos/{repo}/actions/workflows/release.yml/runs?branch=main&event=push&status=success`), falling back to the full tree;
- publish the chosen base as a `compare-base` output.

hive-mind's implementation is `lastGreenPushAncestor` / `getPushChangedFiles` in `scripts/detect-code-changes.mjs` (PR link-assistant/hive-mind#4223).
