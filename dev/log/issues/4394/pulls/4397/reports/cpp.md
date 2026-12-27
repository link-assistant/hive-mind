At d91bf24b5d48e170730a8eb50aecae08567978e7, release.yml calls scripts/run-with-budget-warning.sh, but [workflows.yml](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/blob/d91bf24b5d48e170730a8eb50aecae08567978e7/.github/workflows/workflows.yml) runs actionlint on the inline shell and has no separate ShellCheck pass over the invoked script. This is the same coverage gap being fixed for external probes in [Hive Mind PR 4397](https://github.com/link-assistant/hive-mind/pull/4397).

To reproduce in a disposable checkout, append the following to scripts/run-with-budget-warning.sh and run the workflow lint steps. The actionlint invocation has no changed YAML to check. Running ShellCheck directly on the script catches SC2155.

```sh
export RESULT=$(date)
```

As a workaround run `git ls-files -z '*.sh' | xargs -0 -r shellcheck -S warning` locally. Consider porting the standalone ShellCheck job from the Rust template including its pinned installation, adding its result to the status gate and testing that a script-only change selects the job.
