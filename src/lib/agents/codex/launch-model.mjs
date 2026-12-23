import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAgenticCliAutoUpdateEnabled, listAgenticCliUpdateTargets } from '../cli/agentic-cli-updater.mjs';
import { isFormalAiModel } from '../../formal-ai/model.mjs';
import { getModelFromArgs } from '../../models/args.mjs';
import { getConfiguredCodexProvider } from '../../../models/codex-provider.mjs';
import { mapModelToId } from './runtime/options.mjs';
import { isVersionedCodexModel, resolveRuntimeDefaultModel, validateRuntimeModelName } from '../../../models/index.mjs';
import { readConfiguredProviderModel } from '../tools/runtime/provider-projection.mjs';

const execFileAsync = promisify(execFile);
const probeHome = 'HOME="$(mktemp -d)"; export HOME CODEX_HOME="$HOME/codex"; mkdir "$CODEX_HOME";';
const probeCatalogue = `
command=codex
if [ "\${HIVE_MIND_ALLOW_STOCK_CODEX:-1}" = 0 ] && [ -n "$HIVE_MIND_IMAGE_NATIVE_BIN" ]; then
  command="$HIVE_MIND_IMAGE_NATIVE_BIN/codex"
elif [ -x "\${BUN_INSTALL:-/nonexistent}/bin/codex" ]; then
  command="$BUN_INSTALL/bin/codex"
fi
"$command" --version
exec "$command" debug models`;
const refreshCli = `
import { pathToFileURL } from 'node:url';
// Older images install solve directly in src, newer ones in src/cli.
const launcher = pathToFileURL(process.argv[1]);
const source = new URL(launcher.pathname.endsWith('/cli/solve.mjs') ? '../' : './', launcher);
const { ensureAgenticCliFreshness } = await import(new URL('lib/agents/cli/agentic-cli-freshness.mjs', source));
const result = await ensureAgenticCliFreshness({ tools: ['codex'], force: true });
if (result.status !== 'checked' || result.failed.length) process.exit(1);
`;
const refreshScript = 'node --input-type=module -e "$1" "$(readlink -f "$(command -v solve)")";';
let imageCatalogue;

async function readImageCatalogue(image, { run, useNative, refresh = false }) {
  const sandbox = refresh ? [] : ['--network=none', '--read-only', '--tmpfs', '/tmp'];
  const native = useNative ? ['--env', 'HIVE_MIND_ALLOW_STOCK_CODEX=0'] : [];
  const script = `${probeHome}${refresh ? refreshScript : ''}${probeCatalogue}`;
  const args = ['run', '--rm', ...sandbox, ...native, '--entrypoint', '/bin/sh', image, '-ec', script, 'codex-catalogue', ...(refresh ? [refreshCli] : [])];
  const { stdout } = await run('docker', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: refresh ? 180_000 : 20_000 });
  const newline = stdout.indexOf('\n');
  const version = /^codex-cli (\S+)$/u.exec(stdout.slice(0, newline).trim())?.[1];
  const { models } = JSON.parse(stdout.slice(newline + 1));
  if (!Array.isArray(models) || !models.length || models.some(model => !model || typeof model.slug !== 'string')) throw new Error('Codex returned an invalid model catalogue.');
  return { version, models: models.map(model => model.slug) };
}

// A default has already been resolved to the backend's spelling. Preserve it.
export async function resolveCodexConnectionModel(model, { useRouter, codexProvider, log }) {
  const configuredModel = await readConfiguredProviderModel('codex', { useRouter });
  if (model?.toLowerCase() === 'default') {
    const selected = await resolveRuntimeDefaultModel('codex', { useRouter, configuredModel, codexProvider: codexProvider ?? undefined, log });
    if (!selected) await log('No eligible default model in the Codex catalogue. Choose an available model with --model.');
    return selected;
  }
  return codexProvider || model === configuredModel ? model : mapModelToId(model);
}

/** Check the selected task image before creating the tracked task container. */
export async function validateCodexLaunchModel({ args = [], model = getModelFromArgs(args), image, digest, env = process.env, homeDir, run = execFileAsync, readConfigured = readConfiguredProviderModel }) {
  if (isFormalAiModel(model)) return null;
  const provider = await getConfiguredCodexProvider({ env, homeDir });
  if (provider) {
    const validation = await validateRuntimeModelName(model ?? 'default', 'codex', { env, codexProvider: provider });
    return validation.valid ? null : validation.message;
  }
  if (!isVersionedCodexModel(model)) return null;
  if (model === (await readConfigured('codex', { env, homeDir }))) return null;
  const useNative = env.HIVE_MIND_ALLOW_STOCK_CODEX === '0' || env.CODEX_AUTH_HOME !== undefined;
  const cacheKey = digest && `${digest}:${useNative}`;
  let catalogue;
  try {
    if (cacheKey && imageCatalogue?.key === cacheKey) catalogue = imageCatalogue.catalogue;
    else {
      catalogue = await readImageCatalogue(image, { run, useNative });
      if (cacheKey && run === execFileAsync) imageCatalogue = { key: cacheKey, catalogue };
    }
  } catch {
    return `Could not verify Codex model "${model}" in task image "${image}". Check the task image and its codex debug models output before retrying.`;
  }
  const validate = availableModels => validateRuntimeModelName(model, 'codex', { availableModels, env });
  if ((await validate(catalogue.models)).valid) return null;

  const missing = `Codex model "${model}" is absent from the catalogue in task image "${image}"${catalogue.version ? ` (Codex ${catalogue.version})` : ''}.`;
  const updateDisabled = args.some((arg, index) => arg === '--no-tool-update' || arg === '--tool-update=false' || (arg === '--tool-update' && args[index + 1] === 'false'));
  const target = listAgenticCliUpdateTargets(env, { only: ['codex'] })[0];
  if (!useNative && !updateDisabled && target && isAgenticCliAutoUpdateEnabled(env)) {
    try {
      // The updater shipped in an older image can reject a release the host accepts.
      const updated = await readImageCatalogue(image, { run, refresh: true });
      if ((await validate(updated.models)).valid) return null;
      return `${missing} The task image's updated catalogue also omits it. Choose an available model.`;
    } catch {
      return `${missing} Codex could not pass the update or catalogue probe in the task image. Update the image or choose an available model.`;
    }
  }
  return `${missing} Update the task image or choose an available model.`;
}
