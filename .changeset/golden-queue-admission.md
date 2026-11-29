---
'@link-assistant/hive-mind': patch
---

Use 61.8% as the Telegram solve queue's default admission threshold for RAM, CPU, disk, GitHub API, and the Claude and Codex five-hour windows. Scale weekly thresholds by subscription size, with 93%, 97%, and 99% on $100, $200, and $500 plans. Hide missing five-hour windows from the limits display and task snapshots. Accept decimal percentages in Links Notation and show the effective thresholds in waiting messages and `/limits`.
