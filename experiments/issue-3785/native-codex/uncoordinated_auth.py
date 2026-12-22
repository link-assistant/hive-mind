"""Keep the refresh-lock implementation out of the storage-only control."""


def storage_only(source):
    # Keep the canonical source intact for the coordinated implementation and
    # its standalone tests. This earlier experiment has no refresh-lock callers.
    replacements = [
        ("OpenOptions, TryLockError};", "OpenOptions};"),
        ('const LOCK: &str = ".hive-mind-refresh.lock";\n', ''),
        ('\n    pub(crate) fn try_lock(', '\n    #[cfg(any())]\n    pub(crate) fn try_lock('),
        ('\n#[derive(Debug)]\npub(crate) struct RefreshLock', '\n#[cfg(any())]\n#[derive(Debug)]\npub(crate) struct RefreshLock'),
        ('\nimpl RefreshLock {', '\n#[cfg(any())]\nimpl RefreshLock {'),
    ]
    for before, after in replacements:
        if source.count(before) != 1:
            raise SystemExit(f"Unexpected native refresh-lock source: {before.strip()}")
        source = source.replace(before, after, 1)
    return source
