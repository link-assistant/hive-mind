#!/usr/bin/env node
// Issue #4261: replay the kill diagnosis for a real execution log.
// Usage: node experiments/issue-4261-kill-cause-from-log.mjs [log|-] [exitCode] [oomKills]
// Without a log (or with `-`) a built-in sample shaped like `failure-667779fa.log`
// is used: a V8 heap abort quoted inside a Claude tool_result, then a SIGKILL.
import fs from 'fs';
import zlib from 'zlib';
import { describeKillCause } from '../src/session-kill-diagnostics.lib.mjs';
import { findFatalMemoryMarker, findAgentSignalExit } from '../src/child-exit.lib.mjs';

const [, , logPath, exitCodeArg = '1', oomKillsArg = '5'] = process.argv;
const at = time => `[2026-12-09T${time}.000Z]`;
const SAMPLE_LOG = [`${at('14:36:55')} [STDOUT] [HIVE-MIND SOLVE] {"phase":"executing","since":"2026-12-09T14:36:55.801Z","at":"2026-12-09T14:36:55.802Z"}`, `${at('14:45:29')} [INFO]         "content": "apps/api typecheck: <--- Last few GCs --->\\napps/api typecheck: FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\\nExit status 134",`, `${at('14:45:29')} [INFO]         "is_error": false`, `${at('15:06:08')} [INFO] Killed`, `${at('15:06:08')} [ERROR] ❌ Claude command failed with exit code 137 (SIGKILL)`, `${at('15:07:59')} [ERROR] Critical error (CLAUDE execution failed with Claude command failed with exit code 137 (SIGKILL))`].join('\n');
const readLog = path => {
  const raw = fs.readFileSync(path);
  return (path.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString('utf8');
};
const logText = logPath && logPath !== '-' ? readLog(logPath) : SAMPLE_LOG;
console.log('fatal marker (unquoted):', findFatalMemoryMarker(logText));
console.log('fatal marker (incl. quoted):', findFatalMemoryMarker(logText, { includeQuoted: true }));
console.log('agent signal exit:', findAgentSignalExit(logText));
const diagnosis = describeKillCause({ logText, oomKilled: true, exitCode: Number(exitCodeArg), reportedCgroupMemory: { oomKills: Number(oomKillsArg), oomEvents: 26 } });
console.log(JSON.stringify({ cause: diagnosis.cause, summary: diagnosis.summary, lastPhase: diagnosis.lastPhase, evidence: diagnosis.evidence }, null, 2));
