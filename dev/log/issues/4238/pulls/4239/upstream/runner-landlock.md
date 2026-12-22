### Description

Homebrew applies reduced network restrictions during Linux Docker builds because the GitHub-hosted Ubuntu 24.04 runner exposes Landlock ABI 8. Its current network sandbox reports that it needs ABI 10 for full coverage. Can the standard images plan for a kernel with the newer Landlock ABI, or identify a hosted label where this is available?

### Platforms affected

GitHub Actions standard `ubuntu-24.04` (x64) and `ubuntu-24.04-arm` (arm64).

### Image version and build link

- x64 `20261122.23.1` ([standard image build](https://github.com/link-assistant/hive-mind/actions/runs/46784198335/job/143207620084)) and `20261129.29.1` ([DinD image build](https://github.com/link-assistant/hive-mind/actions/runs/46784198335/job/143207620280)).
- arm64 `20261122.193.1` ([standard image build](https://github.com/link-assistant/hive-mind/actions/runs/46784198335/job/143207620110) and [DinD image build](https://github.com/link-assistant/hive-mind/actions/runs/46784198335/job/143207620158)).

### Is it a regression?

No earlier runner image with ABI 10 has been established. All four builds succeeded with reduced network sandbox coverage.

### Expected behavior

Expose full Landlock network restrictions on a supported hosted label or document which labels provide Landlock ABI 10 and the upgrade path for the standard runners.

### Actual behavior

The container inherits ABI 8 and Homebrew prints `Warning: Landlock ABI 10 or later is required to deny all network access; found ABI 8. Applying the network restrictions supported by this kernel.` The package installation completes.

### Repro steps

Run this step on each affected runner label. It uses the same standard base image and Brew install as the linked builds.

```yaml
- run: |
    docker build --progress=plain --no-cache - <<'DOCKERFILE'
    FROM ghcr.io/link-foundation/box:2.10.6
    USER box
    RUN HOMEBREW_NO_AUTO_UPDATE=1 brew install jq
    DOCKERFILE
```

On x64 and arm64 the runner can also query its kernel directly with `python3 -c 'import ctypes; print(ctypes.CDLL(None, use_errno=True).syscall(444, None, 0, 1))'`. This invokes `landlock_create_ruleset` in version-query mode. A negative result indicates a syscall error.

Keeping the available Homebrew sandbox protections lets the build proceed. For builds that require full coverage now, use a runner with a verified ABI 10 or later kernel. A runner image fix would enable the Landlock LSM with a kernel that implements ABI 10 and add a version-query check to the image validation workflow so future rollouts preserve that coverage.
