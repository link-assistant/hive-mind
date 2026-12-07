import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAntigravityProviderSettings, formatAntigravityFrame, runAntigravitySession } from './antigravity.lib.mjs';
import { FORMAL_AI_MODEL_ALIAS, isFormalAiModel } from './formal-ai-model.lib.mjs';
import { resolveFormalAiToolExecution } from './formal-ai.lib.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from './geolocation-policy.lib.mjs';
import { getDockerIsolationImage } from './hive-mind-image.lib.mjs';
import { logFinalPrompts } from './prompt-log.lib.mjs';
import { buildRouterTaskEnv, isRouterEnabled, resolveRouterTaskRoute } from './router-isolation.lib.mjs';

const planningDenyRules = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*/*)', 'unsandboxed(*)'];

export function buildAntigravityPlanningInvocation({ model, systemPrompt, userPrompt, schema, env, effort }) {
  const prompt = `<TRUSTED_SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</TRUSTED_SYSTEM_INSTRUCTIONS>\n${userPrompt}`;
  const settings = { ...buildAntigravityProviderSettings({ model, env }), allowNonWorkspaceAccess: false, toolPermission: 'strict', permissions: { deny: planningDenyRules } };
  const args = ['--disable-slash-commands', '--settings', JSON.stringify(settings), '--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (model && model.toLowerCase() !== 'auto') args.push('--model', isFormalAiModel(model) ? FORMAL_AI_MODEL_ALIAS : model);
  if (effort) args.push('--effort', effort);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  return { command: env.ANTIGRAVITY_PATH || 'agy', args, input: formatAntigravityFrame(prompt), prompt, format: 'duplex', env };
}

export async function planTaskWithAntigravity({ argv, model, prompt, systemPrompt, screenName, log, baseEnv = process.env }) {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-agy-plan-'));
  let formalAi;
  try {
    const emptyGhConfig = join(cwd, 'empty-gh');
    await mkdir(emptyGhConfig, { mode: 0o700 });
    const env = { ...baseEnv, ...buildGeolocationEnv(argv), GH_CONFIG_DIR: emptyGhConfig };
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[name];
    if (isRouterEnabled({ useRouter: argv.useRouter, env })) {
      const { baseUrl, dialect, error } = resolveRouterTaskRoute({ tool: 'antigravity', env });
      if (error || !env.HIVE_MIND_ROUTER_TOKEN) throw new Error(error || 'Antigravity task planning requires a scoped Router token in HIVE_MIND_ROUTER_TOKEN.');
      const forward = buildRouterTaskEnv({ tool: 'antigravity', baseUrl, dialect, token: env.HIVE_MIND_ROUTER_TOKEN, githubMode: 'off' });
      Object.assign(env, { HIVE_MIND_USE_ROUTER: '1', GEMINI_API_KEY: forward.GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL: forward.GOOGLE_GEMINI_BASE_URL });
    } else if (isFormalAiModel(model)) {
      if (argv.isolation === 'docker' && !env.HIVE_MIND_FORMAL_AI_BASE_URL) throw new Error('Antigravity Docker planning with Formal AI requires a container-reachable HIVE_MIND_FORMAL_AI_BASE_URL.');
      formalAi = await resolveFormalAiToolExecution({ tool: 'antigravity', model, toolPath: env.ANTIGRAVITY_PATH || 'agy', workdir: cwd, log, verbose: argv.verbose, env: baseEnv });
      env.GEMINI_API_KEY = formalAi.env.GEMINI_API_KEY;
      env.GOOGLE_GEMINI_BASE_URL = formalAi.env.GOOGLE_GEMINI_BASE_URL;
    }
    const invocation = buildAntigravityPlanningInvocation({ model, systemPrompt: withGeolocationPolicy(systemPrompt, argv), userPrompt: prompt, env });
    await logFinalPrompts({ log, tool: 'antigravity (task)', prompts: [{ kind: 'combined', text: invocation.prompt, delivery: 'stream-json stdin' }] });
    if (argv.isolation === 'docker') {
      const forwarded = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'TZ'].filter(key => env[key]).flatMap(key => ['--env', key]);
      invocation.args = ['run', '--rm', '--interactive', '--workdir', '/tmp/hive-planning', '--entrypoint', 'agy', ...forwarded, getDockerIsolationImage({ env }), ...invocation.args];
      invocation.command = 'docker';
    } else if (argv.isolation === 'screen') {
      const inputFile = join(cwd, 'prompt.ndjson');
      await writeFile(inputFile, invocation.input, { mode: 0o600 });
      // Start a detached screen session and wait for it to exit. Pipe output
      // back outside the terminal so NDJSON is not altered by the PTY.
      invocation.args = ['-D', '-m', '-S', screenName, 'sh', '-c', 'input=$1; output=$2; shift 2; "$@" < "$input" > "$output" 2>&1; printf "%s\\n" "$?" > "$output.status"', 'agy-plan', inputFile, join(cwd, 'result.ndjson'), invocation.command, ...invocation.args];
      invocation.command = 'screen';
      invocation.input = '';
    }
    if (argv.isolation === 'screen') {
      // Read the native exit status and records after screen has reaped agy.
      invocation.args = ['-c', '"$@" || exit $?; cat result.ndjson || exit $?; exit "$(cat result.ndjson.status)"', 'agy-plan', invocation.command, ...invocation.args];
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
