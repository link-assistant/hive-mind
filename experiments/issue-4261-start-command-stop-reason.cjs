// Issue #4261 §9/§12: start-command@0.46.0 reports an operator `$ --stop` that
// escalated to SIGKILL as "signal (SIGKILL; cause unknown)", and the kept-container
// footer prints the sticky container-wide OOMKilled flag as the Reason.
// Usage: node experiments/issue-4261-start-command-stop-reason.cjs <start-command package dir>
const { join } = require('path');
// Default: the local install, then the global npm and bun installs.
const pkg = process.argv[2] || [join(__dirname, '../node_modules/start-command'), join(require('child_process').execSync('npm root -g', { encoding: 'utf8' }).trim(), 'start-command'), join(require('os').homedir(), '.bun/install/global/node_modules/start-command')].find(dir => require('fs').existsSync(join(dir, 'package.json')));
if (!pkg) throw new Error('start-command not found: pass its package directory as the first argument');
const { resolveExitReason } = require(join(pkg, 'src/lib/exit-reason.js'));
const { buildDockerKeptReasonSnippet } = require(join(pkg, 'src/lib/docker-cleanup.js'));
// Record of a session stopped with `$ --stop` (stopRequestedAt recorded), whose
// container had a child OOM-killed hours earlier (sticky OOMKilled / oom_kill).
const record = {
  exitCode: 137,
  oomKilled: true,
  cgroupMemory: { oomEvents: 8, oomKills: 5 },
  options: { onKillResume: true, stopRequestedAt: '2026-12-09T18:00:14.870Z', exitEvidence: { mainOom: false, daemonRestart: false } },
};
console.log('exitReason:', resolveExitReason({ exitCode: record.exitCode, logTail: '', oomKilled: record.oomKilled, cgroupMemory: record.cgroupMemory, exitEvidence: record.options.exitEvidence }));
const { execFileSync } = require('child_process');
const footer = execFileSync('sh', ['-c', `__start_command_exit=137; __start_command_oom=true; ${buildDockerKeptReasonSnippet()}; printf 'Reason: %s\\n' "$__start_command_reason"`]).toString();
process.stdout.write(footer);
