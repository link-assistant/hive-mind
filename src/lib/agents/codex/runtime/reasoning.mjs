/** Load token-free CLI capabilities through the shared read-through catalogue cache. */
import { resolveCodexReasoningEffort } from './options.mjs';
import { buildDefaultCatalogueFetchers, loadModelCatalogue } from '../../../models/catalogue.mjs';
import { fetchCodexCliCatalogue } from '../../../models/catalogue-fetch.mjs';

export const resolveRuntimeCodexReasoningEffort = async (argv, { getCatalogue = loadModelCatalogue, env = process.env, log = null, maxEffort = null, ...options } = {}) => {
  let catalogue;
  if (argv?._codexProvider) {
    catalogue = { sources: [{ id: 'configured-provider', status: 'ok', models: argv._codexProvider.models ?? [] }] };
    const result = resolveCodexReasoningEffort(argv, { catalogue, maxEffort });
    if (log) await log(`Codex reasoning effort: ${result.reasoningEffort ?? 'model default'} (${result.source})`, { verbose: true });
    return result;
  }
  const binary = argv?.codexPath || env.CODEX_PATH || 'codex';
  const routed = argv?.useRouter || /^(1|true|yes)$/i.test(String(env.HIVE_MIND_USE_ROUTER ?? ''));
  try {
    catalogue = await getCatalogue({
      ...options,
      tool: 'codex',
      env,
      codexBinary: binary,
      // Runtime selection must not start a router container or request vendor APIs.
      sourceIds: [...(routed ? ['router'] : []), 'codex-cli', 'models-dev', 'bundled'],
      cacheOnlySourceIds: ['router', 'models-dev'],
      fetchers: options.fetchers ?? {
        ...buildDefaultCatalogueFetchers(),
        'codex-cli': () => fetchCodexCliCatalogue({ binary, env }),
      },
    });
  } catch (error) {
    const reason = ['EACCES', 'ENOENT', 'ETIMEDOUT', 'ENOSPC'].includes(error?.code) ? error.code : 'catalogue error';
    if (log) await log(`Codex effort metadata unavailable (${reason}). Using local defaults.`, { verbose: true, level: 'warning' });
  }
  const result = resolveCodexReasoningEffort(argv, { catalogue, maxEffort });
  if (log) await log(`Codex reasoning effort: ${result.reasoningEffort ?? 'model default'} (${result.source})`, { verbose: true });
  return result;
};
