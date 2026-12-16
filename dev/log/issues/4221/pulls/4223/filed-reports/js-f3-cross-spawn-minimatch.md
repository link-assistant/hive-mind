> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

No template issue covers this yet. Searches for `cross-spawn`, `GHSA-ghv9-86vm-4v8m` and `minimatch` returned nothing open; #279 and #307 are closed older advisories.

**Evidence**
- `package.json:72` pins `"command-stream": "2.4.0"` (devDependency). command-stream pins `cross-spawn` exactly to `7.0.6`, and so do all versions through the latest 3.0.0 (`npm view command-stream@3.0.0 dependencies.cross-spawn` → `7.0.6`).
- `package-lock.json:1138-1140` locks `node_modules/cross-spawn` to `7.0.6`.
- `examples/universal-app/package-lock.json:2847-2848` also locks `cross-spawn` `7.0.6`, reached through `builder-util`, `@malept/cross-spawn-promise` and `@ionic/utils-subprocess` (all `^7.0.x`).
- `deno.lock:483` locks `cross-spawn@7.0.6` too. npm audit does not check `deno.lock`.
- `package.json:104-107` and `examples/universal-app/package.json:78` set the scoped override `"minimatch@>=7 <11": "^11.0.4"`. That range still resolves inside `11.0.0–11.0.6`, which GHSA-cf2h-pxjq-68xw (high, published after 11-30) marks vulnerable. GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75 (both moderate) cover `<=11.0.7`.
- `.github/workflows/security.yml:125-157` runs a matrix over `.`, `examples/universal-app` and `.github/actions/artifact-transport` with `AUDIT_LEVEL: high`. `scripts/npm-audit-report.mjs:274` runs `npm audit --package-lock-only --json` without `--omit=dev`, so dev-only chains count.
- Running the template's own gate locally (`AUDIT_LEVEL=high node scripts/npm-audit-report.mjs`) exits 1 in all three directories:
  - `.`: "4 advisory(ies); 2 fail this job" (cross-spawn critical, with no non-breaking fix; minimatch high).
  - `examples/universal-app`: "5 advisory(ies); 2 fail this job".
  - `.github/actions/artifact-transport`: "4 advisory(ies); 1 fail this job" (minimatch high).
- `npm audit --package-lock-only --omit=dev` reports 0 vulnerabilities for `.` and `examples/universal-app`, so the exposure is dev and build tooling only. `artifact-transport` still fails with `--omit=dev` (minimatch high, glob moderate).
- Open #328 notes that a red audit does not block release or publication, so releases would continue during this window.

**Minimal reproduction** (no install needed)
```bash
git clone --depth 1 https://github.com/link-foundation/js-ai-driven-development-pipeline-template t && cd t
npm audit --package-lock-only            # cross-spawn 7.0.0 - 7.0.6 critical; minimatch high
AUDIT_LEVEL=high node scripts/npm-audit-report.mjs; echo $?   # 1
(cd examples/universal-app && npm audit --package-lock-only)
```

**Workaround**
Add an npm override for the root lockfile. `npm audit fix` alone cannot fix it, because it proposes `--force` and a downgrade to command-stream@1.0.0. For `examples/universal-app`, a plain `npm audit fix --package-lock-only` moves cross-spawn to 7.1.x.

**Suggested fix** (verified in a scratch copy: `npm install --package-lock-only` followed by `npm audit` reports "found 0 vulnerabilities", with cross-spawn resolved to 7.1.2)
```jsonc
// package.json and examples/universal-app/package.json
"overrides": {
  "cross-spawn": "^7.1.0",
  "minimatch@>=7 <=11.0.7": "^11.0.8",   // replaces "minimatch@>=7 <11": "^11.0.4"
  "glob@>=9 <=14.0.1": "^14.0.2"
}
```
- Apply the same minimatch bump in `.github/actions/artifact-transport/package.json`.
- Regenerate `deno.lock`.
- Upstream: ask command-stream to depend on `cross-spawn` `^7.1.0` instead of the exact `7.0.6`, then drop the override.

