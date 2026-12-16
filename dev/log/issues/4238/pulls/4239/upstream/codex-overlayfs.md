I found a Linux case of the same early-return behavior in Codex CLI 0.164.0. In this [public Docker publish job](https://github.com/link-assistant/hive-mind/actions/runs/46784198335/job/143207620084), `codex mcp add` at step `#44` and `codex mcp list` at `#46` both succeed, but both print `WARNING: failed to clean up stale arg0 temp dirs: Invalid cross-device link (os error 18)`. The warning occurs in all four standard and DinD publish jobs on Linux x64 and arm64.

Run the following Dockerfile with BuildKit using kernel OverlayFS with `redirect_dir` disabled. The second layer reproduces the filesystem operation that fails when the source directory originates in a lower layer.

```dockerfile
FROM python:3.13-alpine
RUN mkdir -p /probe/lower && touch /probe/lower/.lock
RUN python3 -c 'import os, tempfile; os.rename("/probe/lower", tempfile.mkdtemp(dir="/probe"))'
```

The [OverlayFS documentation](https://docs.kernel.org/filesystems/overlayfs.html#renaming-directories) describes this `EXDEV` behavior. [Codex 0.164.0's janitor](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/arg0/src/lib.rs#L475-L500) locks the entry, tries to rename it, and returns on errors other than `NotFound`. A lower-layer directory can therefore prevent later writable entries from being cleaned. The public job shows the actual Codex warning. The minimal Dockerfile isolates the filesystem condition.

Our build workaround removes `$HOME/.codex/tmp/arg0-linux` from the disposable image layer before the first registration command and after each Codex command that uses it. No Codex session is active during those build steps. The parent configuration stays in place. A CLI fix could keep the lock-and-rename protection, skip the individual entry on `EXDEV`, and continue cleaning writable entries. A dedicated per-runtime scratch path on a writable filesystem could also prevent old helper directories from appearing in fresh sessions.
