// Issue #4193: does $(QUIET_PROBE) keep a failing command's stderr out of the
// terminal while still capturing it for isRateLimitError?
import { $ } from 'command-stream';
import { QUIET_PROBE } from '../src/quiet-probe.lib.mjs';
const result = await $(QUIET_PROBE)`sh -c 'echo "GraphQL: API rate limit already exceeded for user ID 1." >&2; exit 1'`;
console.log(JSON.stringify({ code: result.code, stderr: String(result.stderr).trim() }));
