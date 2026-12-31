# Memory inside a limited worker

[The incident](https://github.com/link-assistant/hive-mind/issues/2838) on 2.34.0 used a 3,135,373,312-byte limit with no extra swap. Preflight read host availability. After a compiler kill, a Claude run inspected host figures and retried with concurrent jobs. Claude itself then died. The Codex prompt added in 2.34.3 left other tools and the two-worker hive case exposed.

Linux documents separate [memory and swap limits](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files). Prefer the existing cgroup reader over parsing output from free or top. Use the smaller of available host memory and remaining cgroup allowance, crediting only verified available swap within the swap budget. Leave the queue's host measurement separate.

The same local figures feed system resources and preflight. Agent instructions explain the host view and recommend one heavy build job at a time. When there is less than 2 GiB per requested worker, hive warns. That advisory threshold is a project choice. The operator retains the requested concurrency.

`tests/issue-2838-container-budget.test.mjs` reproduced excess available memory and missing guidance. The fixture checks isolation, no duplicate instructions, and the warning threshold. Commit 67b11c0c0 passed 48 focused checks including the related adapters. The fixture does not require allocating the reported memory.
