const TOOL_MODULES = {
  antigravity: '../../agents/tools/antigravity.mjs',
  agent: '../../agents/tools/agent.mjs',
  codex: '../../agents/tools/codex.mjs',
  gemini: '../../agents/tools/gemini.mjs',
  opencode: '../../agents/tools/opencode.mjs',
  qwen: '../../agents/tools/qwen.mjs',
};

export async function resolveUncommittedChangesTool({ argv, claudeLib, importModule = specifier => import(specifier) }) {
  if (argv.useAgentCommander) {
    const agentCommanderLib = await importModule('../../agents/tools/agent-commander.mjs');
    return { agentCommanderLib, checkForUncommittedChanges: agentCommanderLib.checkForUncommittedChanges };
  }

  const toolModule = TOOL_MODULES[argv.tool];
  if (toolModule) {
    const module = await importModule(toolModule);
    return { agentCommanderLib: null, checkForUncommittedChanges: module.checkForUncommittedChanges };
  }

  return { agentCommanderLib: null, checkForUncommittedChanges: claudeLib.checkForUncommittedChanges };
}
