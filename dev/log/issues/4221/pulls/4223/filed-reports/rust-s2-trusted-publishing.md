> Found while auditing link-assistant/hive-mind CI/CD for link-assistant/hive-mind#4221 (PR link-assistant/hive-mind#4223), which compares hive-mind with this template.

**Evidence**

`.github/workflows/release.yml:939-950` (auto-release); the same pattern is at `:1137-1146` (manual release):

```yaml
      - name: Authenticate with crates.io (trusted publishing)
        id: crates_auth
        uses: rust-lang/crates-io-auth-action@3268eb4... # v1.0.6
        continue-on-error: true # Existing repositories may still need token fallback.
      ...
      - name: Verify selected publishing credential
        env:
          CARGO_REGISTRY_TOKEN: ${{ steps.crates_auth.outputs.token || secrets.CARGO_REGISTRY_TOKEN || secrets.CARGO_TOKEN }}
```

Check-run annotations on successful `Auto Release` jobs on `main`: 137440215986 (run 45090928431), 137029617170 (run 44963789174) and 136703062284 (run 44856758554). Each one shows:

```
[failure] Failed to retrieve token from Cargo registry. Status: 400. Error: No Trusted Publishing config found for repository `link-foundation/rust-ai-driven-development-pipeline-template`.
```

The next step in the same job logs `PASS: crates.io publish token and crate scope accepted` and `Release preflight: 1 verified, 0 failed, 0 unknown`. The job succeeds and publishes with the token. The error is expected and handled, but it is reported at error severity: a red line and a "failure" annotation on a green run. That is exactly hive-mind F8. Every repository generated from the template inherits it until it configures trusted publishing. No existing issue covers it (searched "crates-io-auth-action", "trusted publishing", "Trusted Publishing config").

**Minimal reproduction**
```bash
gh api repos/link-foundation/rust-ai-driven-development-pipeline-template/check-runs/137440215986/annotations \
  -q '.[]|.annotation_level+" "+.message'
```

**Workaround**: configure trusted publishing on crates.io for the repository, or ignore the annotation.

**Suggested fix**: only run `crates-io-auth-action` when the repository opts in, for example `if: ... && vars.CRATES_IO_TRUSTED_PUBLISHING == 'true'`. Otherwise go straight to the token and print `::notice::Trusted publishing not enabled; using CARGO_REGISTRY_TOKEN`. Alternatively, do the OIDC exchange in `scripts/preflight-credentials.sh` and classify HTTP 400 "No Trusted Publishing config found" as a `::notice`. Add a policy test that rejects `continue-on-error: true` on steps whose failure is an expected branch.

