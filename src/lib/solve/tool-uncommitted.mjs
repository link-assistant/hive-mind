const TOOL_MODULES = {
  agent: '../tools/agent.mjs',
  codex: '../tools/codex.mjs',
  gemini: '../tools/gemini.mjs',
  opencode: '../tools/opencode.mjs',
  qwen: '../tools/qwen.mjs',
};

export async function resolveUncommittedChangesTool({ argv, claudeLib, importModule = specifier => import(specifier) }) {
  if (argv.useAgentCommander && argv.tool !== 'antigravity') {
    const agentCommanderLib = await importModule('../tools/agent-commander.mjs');
    return { agentCommanderLib, checkForUncommittedChanges: agentCommanderLib.checkForUncommittedChanges };
  }

  const toolModule = TOOL_MODULES[argv.tool];
  if (toolModule) {
    const module = await importModule(toolModule);
    return { agentCommanderLib: null, checkForUncommittedChanges: module.checkForUncommittedChanges };
  }

  return { agentCommanderLib: null, checkForUncommittedChanges: claudeLib.checkForUncommittedChanges };
}
