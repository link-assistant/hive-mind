# CPU admission across tool queues

[The 2.34.0 incident](https://github.com/link-assistant/hive-mind/issues/3048) showed a training container using 543.92% CPU on six cores, 96.3% host user CPU and nearly five hours waiting in a different tool queue. A global 65% threshold made the active task itself the reason every tool waited. Correcting [load-average accounting](../issue-3582/README.md) alone cannot clear a genuinely busy host.

Use the existing [Docker statistics](https://docs.docker.com/reference/cli/docker/container/stats/) sampler once for each live local host observation. Match full container IDs and subtract only measured cores of other identified tool queues for admission. Retain usage by the same tool and unrelated processes. Stale data, failed inventory, remote Docker and bot cgroups retain the unadjusted gate. The displayed CPU remains the measured total. Per-tool slots, subscription, memory, disk and API checks still apply.

No default CPU cap was added. Startup logs show applied CPU and RAM settings. `tests/issue-3048-cpu-admission.test.mjs` replays a saturated worker with another queue waiting and verifies scope, failure and stale data. Commit 975bd7b3d passed 22 focused checks. Live per-container stats were unavailable locally.
