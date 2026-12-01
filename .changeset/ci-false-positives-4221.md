---
'@link-assistant/hive-mind': patch
---

Fix the CI/CD false positives, false negatives and warnings found in issue #4221. A push to `main` is now diffed from the last green head, so a merge after a failed web edit can no longer turn the language-sync check green. `cross-spawn` is overridden to `^7.1.2` (GHSA-ghv9-86vm-4v8m), and the stale image pins are refreshed. The freshness gate now reads full `engines` ranges. Only the first push run of a commit saves the CodeQL TRAP cache. Artifacts are downloaded without v8's deprecated extractor. Every committed npm lockfile is audited. A gh-upload-log attempt that a retry recovers from is logged as a warning. The language-sync check accepts translations that catch up with an English edit already on the base, and zizmor no longer fails on the new local download-artifact call sites.
