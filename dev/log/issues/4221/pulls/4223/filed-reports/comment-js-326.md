Another reproduction of this class from a downstream repository, plus a fix that is already in production.

**What happened** in link-assistant/hive-mind (issue link-assistant/hive-mind#4221):

1. Two direct web edits to `README.md` on main made run 46252942610 red: `lint` (Prettier) failed and `validate-docs` (translation sync) failed.
2. The next push, a merge (run 46260380569), changed other files. The language-sync step compared only that push's diff, so `validate-docs` **passed** even though `README.md` and its translations were still out of sync. This was a false negative.

The template's `scripts/detect-code-changes.mjs` has the same push path (`HEAD^..HEAD`, ignoring `GITHUB_BEFORE_SHA`). Local reproduction:

```bash
git clone -q https://github.com/link-foundation/js-ai-driven-development-pipeline-template repro && cd repro
printf '\n#  Bad   heading\n' >> README.md && git commit -qam "web edit"
echo x > examples/note.txt && git add examples/note.txt && git commit -qm "follow-up"
npx prettier@3.7.4 --check README.md            # exit 1
GITHUB_EVENT_NAME=push GITHUB_BEFORE_SHA=$(git rev-parse HEAD~2) GITHUB_AFTER_SHA=$(git rev-parse HEAD) \
  GITHUB_OUTPUT=/dev/stdout node scripts/detect-code-changes.mjs
# -> "Comparing HEAD^ to HEAD", docs-changed=false, any-code-changed=false: lint and validate-docs are skipped
```

**Workaround:** after any red main push, re-run the checks with `workflow_dispatch`.

**Fix used in hive-mind** (`getPushChangedFiles` / `lastGreenPushAncestor` in `scripts/detect-code-changes.mjs`, PR link-assistant/hive-mind#4223):

1. For push events, diff `GITHUB_BEFORE_SHA..GITHUB_AFTER_SHA` instead of `HEAD^..HEAD`.
2. Keep that range only if `before` has a successful `event=push` run of the same workflow.
3. Otherwise, widen the range back to the newest ancestor with a successful push run (`/actions/workflows/<file>/runs?branch=main&event=push&status=success`).
4. If nothing can be verified, fall back to every tracked file.
5. Publish the chosen base as a `compare-base` output, and feed it to every whole-tree check that diffs (for example `GITHUB_BEFORE_SHA` for docs and language sync).
