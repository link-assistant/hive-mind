# Recovery during repository maintenance

[Original investigation](../4460/README.md) describes the three separate retry budgets and shared CI policy. [Follow-up](https://github.com/link-assistant/hive-mind/issues/4461) requires retaining the point of interruption and both failures after a partial update.

| Requirement | Evidence |
| --- | --- |
| Three initial repairs, three updates, three final repairs | 7722b4197 stores the phase, attempt, head, branch, deadline and solve handoff. A retained CLI restarts at the recorded phase after interruptions at solve 1, acknowledgement 2 and solve 3. The remaining-budget case starts at attempt two and allows one more repair. |
| Gate updates on CI | 805e90e5a checks an empty inventory, completed neutral and skipped checks under the shared policy, red, pending, denied and moving heads. A no-change exit triggers a fresh check. |
| Repeat for outstanding Dependabot PRs by default or observed major and minor changes on request | The bounded three-pass test and successive-head comparisons in fix-all-4458 passed at 805e90e5a. Detection remains opt-in. |
| Preserve both errors | A failed save entering final repair previously hid the update failure. A failed repair also exposed a synthetic credential in diagnostics. Both negative controls passed after 805e90e5a. The original exceptions are available to callers and the CLI sanitizes its output. |

Run `node --test --test-concurrency=1 tests/fix-all-4458.test.mjs tests/issue-4461-fix-checkpoint.test.mjs tests/issue-4461-fix.test.mjs`. All three files passed at 805e90e5a. The CLI runs in a temporary home with simulated provider and solve operations. Live hosted and Telegram delivery remain unverified.
