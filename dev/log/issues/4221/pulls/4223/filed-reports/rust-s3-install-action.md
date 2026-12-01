> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

**Evidence**

`.github/workflows/security.yml:44-46` and `release.yml:769`:

```yaml
      - uses: taiki-e/install-action@cfdb7ed4ccc7c7dce37759eae89dc5674b469b39 # v2.90.3
        with:
          tool: cargo-audit@0.23.0
```

Annotation on `Cargo audit` in scheduled runs 46487262151 (check-run 142090311966) and 45230004269 (137890621377):

```
[warning] install-action: cargo-audit is supported but version 0.23.0 for 'x86_64_linux' is not supported (updating install-action might resolve this); fallback to cargo-binstall
```

The cause is that the v2.90.3 manifest knows cargo-audit only up to 0.22.2, while v2.90.7 knows 0.23.0. Dependabot PR #258 ("bump taiki-e/install-action from 2.90.3 to 2.90.7", opened 2026-11-21) is `MERGEABLE`/`CLEAN` with 40 checks passing, but it has not been merged. Six more Dependabot PRs (#276–#281) are also open. The template has no freshness gate, so this warning is the only signal. No existing issue covers it.

**Minimal reproduction**
```bash
for t in v2.90.3 v2.90.7; do gh api "repos/taiki-e/install-action/contents/manifests/cargo-audit.json?ref=$t" -q .content | base64 -d | jq -c '.latest'; done
# {"version":"0.22.2"}  then  {"version":"0.23.0"}
```

**Workaround**: merge #258.

**Suggested fix**: merge #258. Add a check to `scripts/check-workflow-tools.rs` that every `tool: name@version` pinned through `install-action` exists in that action revision's `manifests/<tool>.json`, so a tool bump cannot outrun the action pin. Alternatively, fail the step when install-action prints `fallback to cargo-binstall`.

