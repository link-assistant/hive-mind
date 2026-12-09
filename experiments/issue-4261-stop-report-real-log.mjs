// Issue #4261: render the /stop report for the real a2917610 log tail.
// Usage: node experiments/issue-4261-stop-report-real-log.mjs <log> [fromLine]
import fs from 'node:fs';
import { describeKillCause } from '../src/session-kill-diagnostics.lib.mjs';
import { buildKillRecoveryNotice } from '../src/session-kill-recovery.lib.mjs';
const [logPath, fromLine = '182000'] = process.argv.slice(2);
const logText = fs.readFileSync(logPath, 'utf8').split('\n').slice(Number(fromLine)).join('\n');
const diagnosis = describeKillCause({ logText, oomKilled: true, exitCode: 137, stopRequestedByUser: true, isolationBackend: 'docker', oomEventObservedAt: '2026-12-09T15:24:39.982Z', reportedExitReason: 'signal (SIGKILL; cause unknown)', reportedCgroupMemory: { limitBytes: 8 * 2 ** 30, peakBytes: 8 * 2 ** 30, oomEvents: 8, oomKills: 5 } });
console.log(JSON.stringify({ summary: diagnosis.summary, autoCommitCutOff: diagnosis.autoCommitCutOff }, null, 2));
console.log(buildKillRecoveryNotice({ diagnosis, exitCode: 137, sessionName: '93b8d1fd', observedAt: '2026-12-09T15:24:39.982Z', stoppedAt: '2026-12-09T18:00:14.000Z', policy: 'resume', attachLogs: true, logAttached: true }));
