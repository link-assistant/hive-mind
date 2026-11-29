// `$({ ...QUIET_PROBE, signal })` still captures stdout without mirroring it,
// and the signal ends a stalled command (issue #4193).
import { $ } from 'command-stream';
import { QUIET_PROBE } from '../src/quiet-probe.lib.mjs';

const ok = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(5_000) })`echo captured`;
console.log(`code=${ok.code} stdout=${JSON.stringify(ok.stdout.toString().trim())}`);
const started = Date.now();
const slow = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(500) })`sleep 5`.catch(error => ({ code: `threw ${error.name}` }));
console.log(`stalled command ended after ${Date.now() - started} ms with code=${slow.code}`);
