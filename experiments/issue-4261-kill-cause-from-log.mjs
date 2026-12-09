#!/usr/bin/env node
// Issue #4261: replay the kill diagnosis for a real execution log.
// Usage: node experiments/issue-4261-kill-cause-from-log.mjs <log> [exitCode] [oomKills]
import fs from 'fs';
import zlib from 'zlib';
import { describeKillCause } from '../src/session-kill-diagnostics.lib.mjs';
import { findFatalMemoryMarker, findAgentSignalExit } from '../src/child-exit.lib.mjs';

const [, , logPath, exitCodeArg = '1', oomKillsArg = '5'] = process.argv;
const raw = fs.readFileSync(logPath);
const logText = (logPath.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString('utf8');
console.log('fatal marker (unquoted):', findFatalMemoryMarker(logText));
console.log('fatal marker (incl. quoted):', findFatalMemoryMarker(logText, { includeQuoted: true }));
console.log('agent signal exit:', findAgentSignalExit(logText));
const diagnosis = describeKillCause({ logText, oomKilled: true, exitCode: Number(exitCodeArg), reportedCgroupMemory: { oomKills: Number(oomKillsArg), oomEvents: 26 } });
console.log(JSON.stringify({ cause: diagnosis.cause, summary: diagnosis.summary, lastPhase: diagnosis.lastPhase, evidence: diagnosis.evidence }, null, 2));
