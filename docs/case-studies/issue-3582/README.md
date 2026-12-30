# Distinguishing CPU time from demand

At about 15:10 UTC on October 20, 2026, [three 20-second observations](https://github.com/link-assistant/hive-mind/issues/3582) measured 62%, 57% and 61% busy while five-minute load was 6.60–6.70 on six CPUs. Dividing load by core count and clamping produced 100% and incorrectly crossed the 65% dispatch threshold.

[Linux process statistics](https://docs.kernel.org/filesystems/proc.html) measure CPU time with cumulative ticks. [Pressure stall information](https://docs.kernel.org/accounting/psi.html) describes waiting. Keep both separate from load. Reuse the existing tick-delta calculation for display and admission, treating idle and I/O wait as non-busy. Show demand and 60-second pressure separately in detailed output, with the shorter interval identified when necessary. The parent issue requests a compact default view.

`tests/resource-scope-4313.test.mjs` already covers 50% busy, 3/6 cores and load 6.7. `tests/issue-3048-cpu-admission.test.mjs` verifies separate demand and pressure output and [other-tool accounting](../issue-3048/README.md). These cases passed with 975bd7b3d. No busy-loop workload was run.
