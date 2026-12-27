# Three cgroup kills and one blocked checkout

[Issue 4421](https://github.com/link-assistant/hive-mind/issues/4421) follows execution `54d22ce2-93e7-4052-b2b6-3e59bbcc61cc` on [universal-translator PR 58](https://github.com/link-foundation/universal-translator/pull/58). Hive Mind 2.60.7 reused Docker container `60b900e119cd` and the same clone. Execution numbering includes the original solve. Recovery numbering starts with its replacement. All times below are UTC.

## Evidence and timeline

The six issue exports and [follow-up](4421-comments.txt) preserve the requirements, including the operator's summary of the bot logs. The five sub-issues had no comments. [PR conversation](pr-58.txt) includes the initiating request, the edited lifecycle comment, session starts, attachment links and the full inline failure log. The three public sanitized downloads were cumulative. Byte comparisons confirmed that uploads 1 and 2 were exact prefixes of upload 3. [One lossless archive](54d22ce2.log.xz) stores all three. [Manifest](sources.tsv) gives SHA-256, byte length and original URL in upload order. To recover and check any upload, select its row.

```sh
cd dev/log/issues/4421/pulls/4425
while read -r hash bytes url; do
  xz -dc 54d22ce2.log.xz | head -c "$bytes" | sha256sum
  printf '%s  %s\n' "$hash" "$url"
done < sources.tsv
```

| Execution | Recovery | Start → finish | Peak bytes | Result and archive lines |
| --- | --- | --- | ---: | --- |
| [1](4406.txt) | — | Dec 20 02:47:58 → 20:28:55 | 2,079,842,304 | Cross-language probe in progress. Main OOM, exit 137 at 32522–32545 |
| [2](4407.txt) | 1 | Dec 20 20:30:28 → Dec 21 09:23:16 | 2,079,887,360 | Lint, unit and directions checks plus CI inspection. Main OOM, exit 137 at 50844–50873 |
| [3](4408.txt) | 2 | Dec 21 09:25:07 → 18:24:11 | 2,079,858,688 | Git staging and commit command started 18:24:11.040, then main OOM at 18:24:11.927. Exit 137 at 63723–63748 |
| [4](4409.txt) | 3 | Dec 21 18:26:05 → 18:26:55 | 1,236,221,952 | 13 changed paths at 63942. Checkout failed at 63974 with `index.lock` already present. Exit 1 before a tool turn |

- Every kill had a recent Docker OOM event, `mainOom=true`, and peak memory at the 2,079,809,536-byte cap. Each watcher sample had zero `oomEvents` and `oomKills`. [Linux cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory) defines the counters and peak independently. A sample taken before termination can miss the kill. The samples alone cannot identify the allocating process or prove a leak. The final commands above are context, not proof of which process consumed the memory.
- The monitor scheduled retries at 20:29:18, 09:23:54 and 18:24:54 (32547, 50875, 63750). Each was accepted by Docker. The launcher even wrote terminal records for executions 2 and 3. [Issue 4399](4399.txt) counted 157, 114 and 5 Hive Mind events. The last phases were running, running, failed. The complete private bot log was not attached to the issue. The published counts and samples are included here.
- The second and third sessions printed generic starts. The lifecycle comment [created Dec 20](https://github.com/link-foundation/universal-translator/pull/58#issuecomment-7893989758) ended up describing only recovery 3. The 39,956,221 and 70,770,282 byte uploads extended past successor launch offsets 39,930,839 and 70,739,077. The final 91,289,820 byte log appeared at 18:35:33, after the [18:26:54 failure](https://github.com/link-foundation/universal-translator/pull/58#issuecomment-7922359225).
- The third execution started a six-file `git add ... && git commit` with no recorded completion. Git reported the existing lock before checkout could switch branches. The branch advice pointed at a missing remote branch. The failure handler created a local commit on `recovery/detached-head` only after checkout failed. The interrupted write is a strong explanation. The historical lock inode and owning PID were not captured.

## Causes, decisions and verification

| Requirement | Mechanism and repair | Regression evidence |
| --- | --- | --- |
| 4406, 4407, 4408 — detect and describe repeated OOMs | Status parsing dropped explicit victim evidence. Pass it through to monitor, diagnostics and task classification. Prioritize a confirmed main OOM on exit 137 over old text. Preserve live-backend, operator, child-event, merged-PR and deliberate-stop checks. Keep individual cgroup samples and the decision in structured logs. | The four-execution fixture uses zero counters. Signature tests cover nested launcher evidence, bare SIGKILL and checkout failure. Existing 2408, 2498 and 4347 tests check competing outcomes. |
| 4399 — preserve each terminal outcome | The monitor skipped finalization when launching a replacement. Its waiting state replaced the previous identity and reused the same comment. Finish the old attempt as superseded with the real exit before waiting. A refused launch has no process exit. Keep each recovery's own heartbeat and outcome on its own comment. | The baseline trace has waiting 1, waiting 2, waiting 3, failed 3. The fixed trace inserts superseded 1 and 2 with exit 137. A separate refusal test expects a null launch exit. |
| 4409 — clear only abandoned locks | The retained checkout had no inspection before branch setup. Resolve the real index with [git rev-parse --git-path](https://git-scm.com/docs/git-rev-parse). [Git's lockfile API](https://git-scm.com/docs/api-lockfile) permits closing a descriptor while retaining ownership. On Linux check Git processes and matching open inodes twice. Refuse uncertain ownership or a changed lock. Move verified stale locks aside. Report index contention directly. | A real `git update-index --add --stdin` holds the lock until SIGKILL. Tests also cover a non-Git open handle, hidden descriptors, a symlink, a linked worktree and cleanup after refusal. |
| Preserve staged, unstaged and untracked work before checkout | Use Git plumbing with a private index. Anchor a working-tree commit under `refs/hive-mind/recovery/<id>`, with the staged commit as second parent. Leave HEAD, index, ignored files and visible edits in place. A stash/pop cycle would have a second interruption window. | Initial checkout fails in a temporary Git repository. The next checkout succeeds. Compare staged, working and untracked bytes both in the ref and on disk. |
| 4421 and follow-up — bounded automation, no duplicates | The shared default was three. Allow five replacements, with flag and environment overrides, zero and report-only opt-outs. Keep existing session ownership, in-flight exclusion, randomized delay, persisted count and replacement latch. Check the same workspace before retrying a tool in watch and auto-merge loops. | Overlapping monitor polls start only three replacements for the four executions. Five in-process retries exhaust the default. Tests also exercise smaller budgets, cancellation and repeated completions. |
| One log and one visible warning per recovery | Freeze the previous execution's byte range before launch. Stream only that slice through existing sanitized publication after notification. Skip a successful prior publication or disabled attachments. Suppress the competing generic start. Retain the warning and explicit restart through later edits. Mark a terminal failure separately. | Check three distinct log contents, titles, monitoring status and three retained comments. Check prior success, failed upload, disabled flags, delayed upload and the final fatal stop. |

The guarded workspace is local to the task. Linux procfs must be available to verify a lock. If a same-user descriptor cannot be inspected, a Python 3 helper requests an [exclusive Linux write lease](https://man7.org/linux/man-pages/man2/F_GETLEASE.2const.html) on the lock and holds it through the rename. Without the helper or kernel support, this restricted case stops safely. If the preflight blocks, exit handlers leave the checkout alone. This includes in-process retries where automatic cleanup, failure commits and development log publication already know the path. Verbose output includes the index path, inode, size and modification time. The checkpoint ref is local and can be inspected with `git show <ref>` and `git show <ref>^2`. No automatic push or reset is involved. Keep the existing resource limits and reduce concurrent workload or raise the task limit if peaks recur. Increasing retries alone cannot make a memory-bound command fit.

The owner checks reuse the existing solve lock and session monitor. Git's native index and commit operations cover worktrees and staged state. A generic PID-file library cannot establish ownership of a Git index lock. The launcher already recorded the terminal events. The missing lifecycle transitions, reporting and workspace handoff belong to Hive Mind. The evidence does not establish a separate defect in the translator, Git, Docker or start-command.

## Additional handoff checks

The replay uses the Docker timestamp from line 63910 as a prefix for the working directory. Retained sessions can have this prefix on both the checkout path and tool lifecycle events. The original parser missed them. An explicit resume can also inherit an older automatic restart offset. The footer, diagnosis and upload now share the most recent boundary, so an earlier successful upload cannot hide a missing log.

A simulated Telegram outage after launch reproduced a missing GitHub log. The predecessor now finishes its PR report while the replacement owns subsequent Telegram updates. A stop during launch preparation closes the pending attempt with no process exit code. The regression for blocked in-process retries holds the lock open through automatic cleanup and confirms the checkout survives until a successful preflight.

## Replay

Run the focused checks from the repository root with dependencies installed.

```sh
node --test --test-concurrency=1 tests/issue-2408-oom-recovery-reporting.test.mjs tests/oom-recovery-4421.test.mjs
node experiments/issue-4421/render.mjs /path/to/baseline > comparison.html
```

The comparison uses actual formatter and comment-edit output from baseline `87615b62c` and the patched tree, with a simulated launcher and GitHub transport. It shows the second kill, when recovery 1 ends and recovery 2 begins. The fourth execution uses an injected exit 1 to verify final reporting independently of the repaired checkout. No host memory exhaustion is required.

![Second OOM lifecycle and comment excerpts](comparison.png)
