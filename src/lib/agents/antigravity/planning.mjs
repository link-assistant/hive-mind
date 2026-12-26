import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANTIGRAVITY_HEADLESS_ENV } from './runtime.mjs';
import { buildAntigravityProviderSettings, formatAntigravityFrame, runAntigravitySession } from '../tools/antigravity.mjs';
import { FORMAL_AI_MODEL_ALIAS, isFormalAiModel } from '../../formal-ai/model.mjs';
import { resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from '../../prompts/geolocation-policy.mjs';
import { getDockerIsolationImage } from '../../cli/hive/mind-image.mjs';
import { logFinalPrompts } from '../../logging/prompt-log.mjs';
import { buildRouterTaskEnv, isRouterEnabled, resolveRouterTaskRoute } from '../../router/isolation.mjs';

const planningDenyRules = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*/*)', 'unsandboxed(*)'];

export function buildAntigravityPlanningInvocation({ model, userPrompt, schema, env, effort }) {
  const settings = { ...buildAntigravityProviderSettings({ model, env }), allowNonWorkspaceAccess: false, toolPermission: 'strict', permissions: { deny: planningDenyRules } };
  const args = ['--disable-slash-commands', '--settings', JSON.stringify(settings), '--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (model && model.toLowerCase() !== 'auto') args.push('--model', isFormalAiModel(model) ? FORMAL_AI_MODEL_ALIAS : model);
  if (effort) args.push('--effort', effort);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  return { command: env.ANTIGRAVITY_PATH || 'agy', args, input: formatAntigravityFrame(userPrompt), format: 'duplex', env: { ...env, ...ANTIGRAVITY_HEADLESS_ENV } };
}

export async function planTaskWithAntigravity({ argv, model, prompt, systemPrompt, screenName, log, baseEnv = process.env }) {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-agy-plan-'));
  let formalAi;
  try {
    const emptyGhConfig = join(cwd, 'empty-gh');
    await mkdir(emptyGhConfig, { mode: 0o700 });
    const env = { ...baseEnv, ...buildGeolocationEnv(argv), GH_CONFIG_DIR: emptyGhConfig };
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[name];
    const routed = isRouterEnabled({ useRouter: argv.useRouter, env });
    if (routed) {
      const { baseUrl, dialect, error } = resolveRouterTaskRoute({ tool: 'antigravity', env });
      if (error || !env.HIVE_MIND_ROUTER_TOKEN) throw new Error(error || 'Antigravity task planning requires a scoped Router token in HIVE_MIND_ROUTER_TOKEN.');
      const forward = buildRouterTaskEnv({ tool: 'antigravity', baseUrl, dialect, token: env.HIVE_MIND_ROUTER_TOKEN, githubMode: 'off' });
      delete env.AGY_ADC_AUTH;
      delete env.GOOGLE_APPLICATION_CREDENTIALS;
      Object.assign(env, { HIVE_MIND_USE_ROUTER: '1', GEMINI_API_KEY: forward.GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL: forward.GOOGLE_GEMINI_BASE_URL });
    } else if (isFormalAiModel(model)) {
      if (argv.isolation === 'docker' && !env.HIVE_MIND_FORMAL_AI_BASE_URL) throw new Error('Antigravity Docker planning with Formal AI requires a container-reachable HIVE_MIND_FORMAL_AI_BASE_URL.');
      formalAi = await resolveFormalAiToolExecution({ tool: 'antigravity', model, toolPath: env.ANTIGRAVITY_PATH || 'agy', workdir: cwd, log, verbose: argv.verbose, env: baseEnv });
      for (const name of ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS']) env[name] = formalAi.env[name];
    }
    const instructions = withTaskMemory(withGeolocationPolicy(systemPrompt, argv));
    const invocation = buildAntigravityPlanningInvocation({ model, userPrompt: prompt, env });
    await logFinalPrompts({
      log,
      tool: 'antigravity (task)',
      prompts: [
        { kind: 'system', text: instructions, delivery: 'workspace AGENTS.md' },
        { kind: 'user', text: prompt, delivery: 'stream-json stdin' },
      ],
    });
    if (argv.isolation === 'docker') {
      env.HIVE_MIND_AGY_PLANNING_RULES = instructions;
      const forwarded = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'TZ', 'HIVE_MIND_AGY_PLANNING_RULES'].filter(key => env[key]).flatMap(key => ['--env', key]);
      forwarded.push('--env', `AGY_CLI_DISABLE_AUTO_UPDATE=${ANTIGRAVITY_HEADLESS_ENV.AGY_CLI_DISABLE_AUTO_UPDATE}`);
      if (routed || formalAi) forwarded.push('--env', 'AGY_ADC_AUTH=false', '--env', 'GOOGLE_APPLICATION_CREDENTIALS=');
      // Write the rule inside the container so remote Docker daemons do not need a host path.
      const setup = 'workdir=$(mktemp -d) || exit; cd "$workdir" || exit; umask 077; printf "%s\\n" "$HIVE_MIND_AGY_PLANNING_RULES" > AGENTS.md || exit; unset HIVE_MIND_AGY_PLANNING_RULES; exec agy "$@"';
      invocation.args = ['run', '--rm', '--interactive', '--entrypoint', 'sh', ...forwarded, getDockerIsolationImage({ env }), '-c', setup, 'agy-plan', ...invocation.args];
      invocation.command = 'docker';
    } else {
      await writeFile(join(cwd, 'AGENTS.md'), instructions, { mode: 0o600 });
    }
    if (argv.isolation === 'screen') {
      const inputFile = join(cwd, 'prompt.ndjson');
      await writeFile(inputFile, invocation.input, { mode: 0o600 });
      // Start a detached screen session and wait for it to exit. Pipe output
      // back outside the terminal so NDJSON is not altered by the PTY.
      const screenArgs = ['-D', '-m', '-S', screenName, 'sh', '-c', 'input=$1; output=$2; shift 2; "$@" < "$input" > "$output" 2>&1; printf "%s\\n" "$?" > "$output.status"', 'agy-plan', inputFile, join(cwd, 'result.ndjson'), invocation.command, ...invocation.args];
      invocation.input = '';
      // Read the native exit status and records after screen has reaped agy.
      invocation.args = ['-c', '"$@" || exit $?; cat result.ndjson || exit $?; exit "$(cat result.ndjson.status)"', 'agy-plan', 'screen', ...screenArgs];
      invocation.command = 'sh';
    }
    const result = await runAntigravitySession({ command: invocation.command, invocation, cwd, env, argv: { model }, log: argv.verbose ? log : undefined });
    if (!result.success) throw new Error(result.errorInfo.message);
    return result.resultSummary;
  } finally {
    try {
      await formalAi?.stop?.();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
