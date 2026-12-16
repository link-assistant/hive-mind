The reverse direction is worth covering too: a **docs** failure followed by a **code-only** push. Found while auditing link-assistant/hive-mind for link-assistant/hive-mind#4221.

- `release.yml:234-238`: `validate-docs` runs only when `docs-changed == 'true'`.
- `scripts/detect_code_changes.py:95-97` diffs `GITHUB_BEFORE_SHA..HEAD` and never asks whether `before` passed.
- `scripts/check-pipeline-status.sh:31` treats `skipped` as passing.

**Reproduction** (scratch clone):

```bash
git clone -q https://github.com/link-foundation/python-ai-driven-development-pipeline-template t && cd t
sed -i '/^## Quick Start/d' README.md && git commit -qam "docs: drop section"   # push 1: validate-docs fails
BEFORE=$(git rev-parse HEAD)
echo '# no-op' >> src/my_package/__init__.py && git commit -qam "code only"      # push 2
GITHUB_EVENT_NAME=push GITHUB_BEFORE_SHA=$BEFORE GITHUB_OUTPUT=/dev/stdout python3 -I scripts/detect_code_changes.py
# docs-changed=false -> validate-docs skipped -> pipeline green, README still lacks "## Quick Start"
bash scripts/check-required-docs.sh; echo $?   # still non-zero
```

The same thing happened in hive-mind: run 46252942610 failed the translation-sync check, and the next push (run 46260380569) passed it while README was still out of sync.

**Workaround:** re-run the failed workflow on the new head (`workflow_dispatch`) instead of relying on the next push.

**Suggested fix** (applied in PR link-assistant/hive-mind#4223): when the `before` SHA has no successful push run of the same workflow, widen the compare base to the newest ancestor that has one, falling back to the full tree. Expose that base as a `compare-base` output and use it for both `any-code-changed` and `docs-changed`. Add regression tests for both directions: code failure then docs push, and docs failure then code push.
