import { log } from './lib.mjs';
import { getConfiguredCodexProvider } from './models/codex-provider.mjs';
import { canonicalFormalAiModel, resolveConfiguredCodexFallbackModel, resolveDefaultFallbackModel, resolveRuntimeDefaultModel, validateAndExitOnInvalidClaudeSubAgentModel, validateAndExitOnInvalidModel } from './models/index.mjs';

export async function prepareSolveModels(argv, safeExit) {
  const tool = argv.tool || 'claude';
  const options = { think: argv.think, thinkingBudget: argv.thinkingBudget, useRouter: argv.useRouter === true, configuredModel: argv._configuredProviderModel };
  let requestedModel = argv.model;
  if (tool === 'codex') {
    const useConfiguredDefault = argv._codexUseDefault || argv.model?.toLowerCase() === 'default';
    options.codexProvider = !useConfiguredDefault && canonicalFormalAiModel(argv.model) ? null : await getConfiguredCodexProvider(options);
    if (options.codexProvider) {
      argv._codexProvider = options.codexProvider;
      if (useConfiguredDefault) requestedModel = 'default';
    } else if (argv.model !== options.configuredModel && ['sol', 'default'].includes(argv.model?.toLowerCase())) {
      requestedModel = await resolveRuntimeDefaultModel(tool, { ...options, configuredModel: useConfiguredDefault ? options.configuredModel : undefined, log });
      if (!argv._fallbackModelExplicit) argv.fallbackModel = resolveDefaultFallbackModel(tool, requestedModel) ?? undefined;
    }
  }
  argv.originalModel ||= requestedModel;
  const onResolved = option => (tool === 'codex' || tool === 'antigravity' ? { onResolved: value => (argv[option] = value) } : {});
  if (!(await validateAndExitOnInvalidModel(requestedModel, tool, safeExit, { ...options, ...onResolved('model') }))) return;
  if (options.codexProvider && !argv._fallbackModelExplicit) {
    argv.fallbackModel = resolveConfiguredCodexFallbackModel(options.codexProvider, argv.model) ?? undefined;
  } else if (argv.fallbackModel && !(await validateAndExitOnInvalidModel(argv.fallbackModel, tool, safeExit, { ...options, providerOnly: Boolean(options.codexProvider), ...onResolved('fallbackModel') }))) {
    return;
  }
  argv.model = canonicalFormalAiModel(argv.model) ?? argv.model;
  if (argv.fallbackModel) argv.fallbackModel = canonicalFormalAiModel(argv.fallbackModel) ?? argv.fallbackModel;

  if (argv.planModel) {
    if (!['claude', 'antigravity'].includes(tool)) {
      await log(`❌ --plan-model supports Claude and Antigravity (current tool: ${tool})`, { level: 'error' });
      await safeExit(1, '--plan-model requires Claude or Antigravity');
      return;
    }
    await validateAndExitOnInvalidModel(argv.planModel, tool, safeExit, { ...options, ...onResolved('planModel') });
  }
  if (argv.subAgentModel) await validateAndExitOnInvalidClaudeSubAgentModel(argv.subAgentModel, tool, safeExit);
}
