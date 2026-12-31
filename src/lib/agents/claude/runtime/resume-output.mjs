import { buildClaudeResumeCommand, buildClaudeAutonomousResumeCommand } from './command-builder.mjs';
import { resumeForTool } from '../../../cli/solve/resume-command.mjs';

const shown = new WeakMap();
export const showResumeCommand = async (sessionId, tempDir, claudePath, model, log, argv = null) => {
  if (!sessionId || !tempDir) return;
  const tool = argv?.tool || 'claude';
  const command = resumeForTool(argv, sessionId, tempDir, tool);
  if (tool !== 'claude' && !command) return;
  const key = argv || log;
  const sessions = shown.get(key) || new Set();
  if (sessions.has(sessionId)) return;
  sessions.add(sessionId);
  shown.set(key, sessions);
  await log('💡 To continue this session:');
  if (tool === 'claude') {
    await log(`   Interactive mode:    ${buildClaudeResumeCommand({ tempDir, sessionId, claudePath, model })}`);
    await log(`   Autonomous mode:     ${buildClaudeAutonomousResumeCommand({ tempDir, sessionId, claudePath, model })}`);
  }
  if (command) await log(`   Solve resume mode:   ${command}`);
  await log('');
};

// solve owns the terminal summary. Adapter attempts can still be followed by
// a retry or an access diagnosis, so they cannot decide what to recommend.
export async function showAdapterResume(sessionId, tempDir, claudePath, model, log, argv) {
  if (!argv?._solveTarget) await showResumeCommand(sessionId, tempDir, claudePath, model, log, argv);
}
