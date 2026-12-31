# Resume after the limit reset

[Issue 3656](https://github.com/link-assistant/hive-mind/issues/3656) asks why setup reported a dirty clone, how to prevent a repeat and how to retain real work. [Issue 3572](https://github.com/link-assistant/hive-mind/issues/3572) covers how the gitlinks got into the parent tree. Both are tracked in [PR 4462](https://github.com/link-assistant/hive-mind/pull/4462).

## Evidence

The [failure report](https://github.com/link-assistant/hive-mind/pull/3531#issuecomment-6289611497) and [execution log](https://gist.github.com/konard/3655f64067677f8f86b02bf55cb8ae47) agree on the order of events on October 20, 2026 UTC. These are the diagnostic observations extracted from the logs. Private bot traffic is excluded.

| Time         | Execution log line | Observation                                                                                                                       |
| ------------ | ------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 11:14:36.672 | 379483             | Setup found an existing checkout and skipped cloning.                                                                             |
| 11:14:39.144 | 379504–379509      | The clone cleanliness check rejected five modified paths under `.claude/worktrees/agent-*`.                                       |
| 11:15:20.908 | 379523 onward      | Recovery started preservation but the worktree paths were already excluded as tool state. There was no ordinary file to preserve. |

Git tracks each embedded worktree as a gitlink when it is added to the parent index. A change inside it can produce a modified entry in the parent's porcelain status. Setup and preservation interpreted the same entries differently. Repeating the clone check on every resume could therefore fail indefinitely. Resetting the parent or deleting worktrees would put unrelated edits at risk.

## Reproduction and prevention

Run `node tests/test-checkout-normalization-4063.mjs`. The resume case uses Git's own worktree and update-index commands to create five tracked mode 160000 entries with dirty files. It checks raw status before and after setup, then repeats with a modified parent file.

- Keep scratch paths out of automatic commits and exclude existing scratch gitlinks from setup's status report.
- In `verifyDefaultBranchAndStatus`, distinguish reused workspaces from fresh clones. Report the number of inherited paths and leave their contents available for recovery.
- Keep the strict failure option for genuine fresh clones. The adjacent test exercises that path with a modified project file.

The fixture covers checkout handling independently of the quota clock. It does not replay the private bot deployment.
