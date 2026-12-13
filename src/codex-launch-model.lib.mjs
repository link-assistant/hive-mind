import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import semver from 'semver';
import { probePublishedCodex } from './agentic-cli-install.lib.mjs';
import { isAgenticCliAutoUpdateEnabled, listAgenticCliUpdateTargets, readLatestPublishedVersion } from './agentic-cli-updater.lib.mjs';
import { getModelFromArgs } from './model-args.lib.mjs';
import { isVersionedCodexModel, validateRuntimeModelName } from './models/index.mjs';
import { readConfiguredProviderModel } from './tool-provider-projection.lib.mjs';

const execFileAsync = promisify(execFile);
const catalogueLimits = { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 20_000 };
const probeScript = 'export HOME="$(mktemp -d)" CODEX_HOME; CODEX_HOME="$HOME/codex"; codex --version; exec codex debug models';
let imageCatalogue;

function readModelIds(stdout) {
  const { models } = JSON.parse(stdout);
  if (!Array.isArray(models) || !models.length || models.some(model => !model || typeof model.slug !== 'string')) throw new Error('Codex returned an invalid model catalogue.');
  return models.map(model => model.slug);
}

async function readImageCatalogue(image, run) {
  const { stdout } = await run('docker', ['run', '--rm', '--network=none', '--read-only', '--tmpfs', '/tmp', '--entrypoint', '/bin/sh', image, '-ec', probeScript], catalogueLimits);
  const newline = stdout.indexOf('\n');
  const version = /^codex-cli (\S+)$/u.exec(stdout.slice(0, newline).trim())?.[1];
  return { version, models: readModelIds(stdout.slice(newline + 1)) };
}

/** Check the selected task image before creating the tracked task container. */
export async function validateCodexLaunchModel({ args = [], model = getModelFromArgs(args), image, digest, env = process.env, homeDir, run = execFileAsync, latest = readLatestPublishedVersion, probe = probePublishedCodex, readConfigured = readConfiguredProviderModel }) {
  if (!isVersionedCodexModel(model)) return null;
  if (model === (await readConfigured('codex', { env, homeDir }))) return null;
  let catalogue;
  try {
    if (digest && imageCatalogue?.digest === digest) catalogue = imageCatalogue.catalogue;
    else {
      catalogue = await readImageCatalogue(image, run);
      if (digest && run === execFileAsync) imageCatalogue = { digest, catalogue };
    }
  } catch {
    return `Could not verify Codex model "${model}" in task image "${image}". Check the task image and its codex debug models output before retrying.`;
  }
  const validate = availableModels => validateRuntimeModelName(model, 'codex', { availableModels });
  if ((await validate(catalogue.models)).valid) return null;

  const missing = `Codex model "${model}" is absent from the catalogue in task image "${image}"${catalogue.version ? ` (Codex ${catalogue.version})` : ''}.`;
  const updateDisabled = args.some(arg => arg === '--no-tool-update' || arg === '--tool-update=false');
  const target = listAgenticCliUpdateTargets(env, { only: ['codex'] })[0];
  if (!updateDisabled && target && isAgenticCliAutoUpdateEnabled(env)) {
    const version = await latest(target);
    if (semver.valid(version) && semver.valid(catalogue.version) && semver.gt(version, catalogue.version)) {
      try {
        const models = await probe({
          version,
          env,
          inspect: async (entrypoint, { env: probeEnv, cwd }) => readModelIds((await run(entrypoint, ['debug', 'models'], { ...catalogueLimits, env: probeEnv, cwd })).stdout),
        });
        if ((await validate(models)).valid) return null;
        return `${missing} The verified @openai/codex ${version} catalogue also omits it. Choose an available model.`;
      } catch {
        return `${missing} Published @openai/codex ${version} could not pass the update or catalogue probe. Run hive-manager audit-config for details or choose an available model.`;
      }
    }
  }
  return `${missing} Update the task image or choose an available model.`;
}
