/** @hive-mind-test-suite default */
// Issue #4055 (F11): "Reproduce retired native usage responses" failed in runs
// 43513683924 (logout) and 43527335157 (malformed) with "Expected the actual G0
// usage snapshot". With CODEX_PROBE_DIAGNOSTICS=1 the CI-built binary answered
// `failed to fetch codex rate limits: application network permission was
// revoked` in 2 of 12 local runs: the pinned upstream revokes an in-flight
// request when a reload sees the owner change before the fixture responds
// (login/src/auth/manager.rs set_cached_auth_locked → invalidate()). That is a
// lost race, so the probe reports it as inconclusive (exit 3) and the workflow
// repeats it instead of failing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const probe = readFileSync(new URL('../experiments/issue-3785/probe-codex-native-limits-generation.py', import.meta.url), 'utf8');
test('the probe treats only the upstream revocation of logout or malformed as inconclusive', () => {
  assert.match(probe, /UPSTREAM_REVOCATION = 'failed to fetch codex rate limits: application network permission was revoked'/);
  assert.match(probe, /args\.mutation in \('logout', 'malformed'\)\s+and result\.get\('error', \{\}\)\.get\('message'\) == UPSTREAM_REVOCATION/);
  assert.match(probe, /sys\.exit\(INCONCLUSIVE\)/);
  // The response is printed only when diagnostics are requested.
  assert.match(probe, /if os\.environ\.get\('CODEX_PROBE_DIAGNOSTICS'\) == '1':\n\s+# .*\n\s+print\(f'DIAGNOSTIC: native usage/);
});
