import { buildClaudeResumeCommand, buildClaudeAutonomousResumeCommand } from './command-builder.mjs';
import { resumeForTool } from '../../../cli/solve/resume-command.mjs';

const shown = new WeakMap();
export const showResumeCommand = async (sessionId, tempDir, claudePath, model, log, argv = null) => {
  if (!sessionId || !tempDir) return;
  const tool = argv?.tool || 'claude';
  const command = resumeForTool(argv, sessionId, tempDir, tool);
  if (tool !== 'claude' && !command) return;
  const key = argv || log;
  if (shown.get(key) === sessionId) return;
  shown.set(key, sessionId);
  await log('💡 To continue this session:');
  if (tool === 'claude') {
    await log(`   Interactive mode:    ${buildClaudeResumeCommand({ tempDir, sessionId, claudePath, model })}`);
    await log(`   Autonomous mode:     ${buildClaudeAutonomousResumeCommand({ tempDir, sessionId, claudePath, model })}`);
  }
  if (command) await log(`   Solve resume mode:   ${command}`);
  await log('');
};
