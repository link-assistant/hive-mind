import { log } from './lib.mjs';
import { getConfiguredCodexProvider } from './models/codex-provider.mjs';
import { canonicalFormalAiModel, resolveConfiguredCodexFallbackModel, resolveRuntimeDefaultModel, validateAndExitOnInvalidClaudeSubAgentModel, validateAndExitOnInvalidModel } from './models/index.mjs';

export async function prepareSolveModels(argv, safeExit) {
  const tool = argv.tool || 'claude';
  const options = { useRouter: argv.useRouter === true };
  if (tool === 'codex') {
    options.codexProvider = canonicalFormalAiModel(argv.model) ? null : await getConfiguredCodexProvider(options);
    if (options.codexProvider) argv._codexProvider = options.codexProvider;
    else if (['default', 'sol'].includes(argv.model?.toLowerCase())) argv.model = await resolveRuntimeDefaultModel(tool, { ...options, log });
  }
  argv.originalModel ||= argv.model;
  const onResolved = option => (tool === 'codex' ? { onResolved: value => (argv[option] = value) } : {});
  if (!(await validateAndExitOnInvalidModel(argv.model, tool, safeExit, { ...options, ...onResolved('model') }))) return;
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
    await validateAndExitOnInvalidModel(argv.planModel, tool, safeExit, { useRouter: options.useRouter });
  }
  if (argv.subAgentModel) await validateAndExitOnInvalidClaudeSubAgentModel(argv.subAgentModel, tool, safeExit);
}
