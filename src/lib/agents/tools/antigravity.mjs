import { withTaskMemory } from '../../prompts/task-memory.mjs';
import { playwrightMcpOptions } from '../../playwright/mcp-options.mjs';
import { recordThinking } from '../effective-thinking.mjs';
import { runAutonomousTask } from '../../cli/tasks/autonomous-task.mjs';
import { execFile } from 'node:child_process';
import { constants, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { ANTIGRAVITY_HEADLESS_ENV, antigravityModelId, buildAntigravityModelArgs, resolveAntigravityEffort } from '../antigravity/runtime.mjs';
import { finalizeBidirectionalHandler, setupBidirectionalHandler } from '../../github/comments/bidirectional-interactive.mjs';
import { isPrepareOnly, logPreparedToolCommand, resolveFormalAiToolExecution } from '../../formal-ai/index.mjs';
import { FORMAL_AI_MODEL_ALIAS, isFormalAiModel } from '../../formal-ai/model.mjs';
import { applyAntigravityPricing, createAntigravityUsageTracker } from '../antigravity/pricing.mjs';
import { recordObservedModel, resetObservedModels } from '../../models/observed-models.mjs';
export { calculateAntigravityPricing } from '../antigravity/pricing.mjs';
import { buildGeolocationEnv } from '../../prompts/geolocation-policy.mjs';
import { createJsonStreamScanner } from '../../runtime/json-stream.mjs';
import { locateNativeCommand } from '../native/native-agent-command.mjs';
import { extractFrameText, logFinalPrompts } from '../../logging/prompt-log.mjs';
import { assertRouterTaskAuthentication, isRouterAuthGuardRequired } from '../../router/auth-guard.mjs';
import { streamWithRouterAuthenticationGuard } from '../../router/command-stream.mjs';
import { shellQuote } from '../../runtime/shell-command.mjs';
import { initProgressMonitoring } from '../../github/solve/progress-monitoring.mjs';
import { createToolCallLoopGuard, resolveRepeatedToolCallLimit } from './runtime/call-loop-guard.mjs';
import { classifyRetryableError, createTransientRetryBudget, retryTransientFailure } from './runtime/retry.mjs';
import { createRetryProgressObserver } from './runtime/retry-progress.mjs';
import { sanitizeObjectStrings } from '../../logging/sanitize/unicode-sanitization.mjs';
import { detectUsageLimit } from '../../limits/usage-limit.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

const execFileAsync = promisify(execFile);
const tool = 'antigravity';
const toolLabel = 'Antigravity CLI';
const defaultCommand = () => process.env.ANTIGRAVITY_PATH || 'agy';
const noop = async () => {};
export { resolveAntigravityEffort } from '../antigravity/runtime.mjs';

export const formatAntigravityFrame = content => JSON.stringify({ event: 'user', message: { content } }) + '\n';

export const readAntigravityCapabilities = async (command = defaultCommand(), { run = execFileAsync } = {}) => {
  const { stdout, stderr } = await run(command, ['--help'], { timeout: 10_000, env: { ...process.env, ...ANTIGRAVITY_HEADLESS_ENV } });
  const help = `${stdout ?? ''}\n${stderr ?? ''}`;
  const has = flag => new RegExp(`(?:^|\\s)${flag}(?=\\s|[=,]|$)`, 'm').test(help);
  const output = has('--output-format');
  const ndjson = output && help.includes('stream-json');
  const json = output && /(?:^|[\s,|])json(?=[\s,|]|$)/m.test(help);
  const format = ndjson && has('--input-format') ? 'duplex' : has('--print') ? (ndjson ? 'stream-json' : json ? 'json' : 'text') : null;
  const permissionFlag = has('--dangerously-skip-permissions') ? '--dangerously-skip-permissions' : has('--yolo') ? '--yolo' : null;
  return { format, permissionFlag, resume: has('--conversation'), settings: has('--settings'), effort: has('--effort'), workspace: has('--add-dir') };
};

export const validateAntigravityConnection = async (_model, { log = console.error, command = defaultCommand() } = {}) => {
  try {
    const { format, permissionFlag } = await readAntigravityCapabilities(command);
    if (!format || !permissionFlag) throw new Error('This version of agy does not advertise an autonomous headless interface');
    return true;
  } catch (error) {
    await log(`❌ ${toolLabel} unavailable: ${error.message}. Install it with curl -fsSL https://antigravity.google/cli/install.sh | bash, or run agy update.`, { level: 'error' });
    return false;
  }
};

export const buildAntigravityInvocation = ({ capability, argv, prompt, workspaceTmpDir, toolWorkspace, settings = {}, settingsFile, planning = false }) => {
  if (!capability.format || !capability.permissionFlag) throw new Error('Update agy to a version with autonomous headless operation');
  const args = planning ? ['--mode', 'plan'] : [capability.permissionFlag];
  const selection = buildAntigravityModelArgs(argv.model, resolveAntigravityEffort(argv), capability.effort === true);
  args.push(...selection.args);
  if (!planning) recordThinking(argv, selection.level ?? null);
  if (argv.resume) {
    if (!capability.resume) throw new Error('This version of agy does not support --conversation');
    args.push('--conversation', argv.resume);
  }
  if (workspaceTmpDir && capability.workspace) args.push('--add-dir', workspaceTmpDir);
  if (toolWorkspace && capability.workspace) args.push('--add-dir', toolWorkspace);
  if (settingsFile || Object.keys(settings).length) {
    if (!capability.settings) throw new Error('This version of agy does not support per-run --settings');
    args.push('--settings', settingsFile ?? JSON.stringify(settings));
  }
  const format = capability.format;
  const nativeGoal = !planning && argv.nativeGoal === true;
  const userPrompt = nativeGoal ? `/goal ${prompt}` : prompt;
  if (format === 'duplex') {
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json');
    return { args, input: formatAntigravityFrame(userPrompt), format, nativeGoal };
  }
  if (format !== 'text') args.push('--output-format', format);
  args.push(`--print=${userPrompt}`);
  return { args, input: '', format, nativeGoal };
};

export function buildAntigravityProviderSettings({ model, env }) {
  const formal = isFormalAiModel(model);
  if (!formal && !env.GEMINI_API_KEY) return {};
  const settings = { modelProvider: 'gemini' };
  if (formal) settings.customModelsConfig = { customModels: { [FORMAL_AI_MODEL_ALIAS]: { modelName: FORMAL_AI_MODEL_ALIAS, toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE' } } };
  return settings;
}

const readAntigravityConfig = async file => {
  try {
    const text = await readFile(file, 'utf8');
    return text.trim() ? JSON.parse(text) : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new Error(`Invalid Antigravity configuration in ${file}: ${error.message}`, { cause: error });
    throw error;
  }
};

export async function prepareAntigravityPlaywright({ capability, argv, cwd, home = homedir(), settings, makeWorkspace }) {
  if (isPrepareOnly(argv)) return;
  const globalConfig = join(home, '.gemini', 'config');
  const configs = await Promise.all([readAntigravityConfig(join(globalConfig, 'mcp_config.json')), readAntigravityConfig(join(cwd, '.agents', 'mcp_config.json'))]);
  const playwrightServers = new Set(
    configs.flatMap(config =>
      Object.entries(config?.mcpServers ?? {})
        .filter(([name, server]) => /playwright/i.test(`${name} ${JSON.stringify(server)}`))
        .map(([name]) => name)
    )
  );
  if (argv.playwrightMcp === false) {
    if (!capability.settings || playwrightServers.size === 0) return;
    const stored = await readAntigravityConfig(join(home, '.gemini', 'antigravity-cli', 'settings.json'));
    const permissions = { ...stored.permissions, ...settings.permissions };
    const deny = [...playwrightServers].map(name => `mcp(${name}/*)`);
    settings.permissions = { ...permissions, deny: [...new Set([...(permissions.deny ?? []), ...deny])] };
    return;
  }
  if (!capability.workspace || playwrightServers.size > 0) return;
  const directory = await makeWorkspace();
  const agents = join(directory, '.agents');
  const installed = await locateNativeCommand('playwright-mcp', process.env.PATH).catch(() => null);
  const launcher = installed ? { command: 'playwright-mcp', args: [] } : { command: 'npx', args: ['--offline', '--no-install', '@playwright/mcp'] };
  await mkdir(agents, { mode: 0o700 });
  await writeFile(
    join(agents, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        playwright: {
          command: launcher.command,
          args: [...launcher.args, ...playwrightMcpOptions()],
          timeoutSeconds: 600,
        },
      },
    }),
    { mode: 0o600 }
  );
}

const normalizeProgress = (tasks, limit) => {
  const valid = task => typeof task?.content === 'string' && task.content.trim() && ['pending', 'in_progress', 'completed'].includes(task.status);
  if (!Array.isArray(tasks) || tasks.length > limit || !tasks.every(valid)) return null;
  return tasks.map(({ content, status }) => ({ content: content.trim().replace(/\s+/g, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;').slice(0, 250), status }));
};

const nativeProgressStatuses = { done: 'completed', in_progress: 'in_progress', pending: 'pending', failed: 'pending', skipped: 'pending' };

export const readAntigravityProgress = async (event, progressDirectory) => {
  const step = event.step_update;
  const tool = step?.tool_info;
  const input = tool?.parameters;
  if (event.event !== 'step_update' || step?.state !== 'DONE' || !input || tool.error) return null;
  if (tool.name === 'update_steps') {
    const steps = input.steps;
    if (!Array.isArray(steps) || steps.length > 12) return null;
    return normalizeProgress(
      steps.map(task => {
        if (typeof task?.title !== 'string' || !task.title.trim() || !Object.hasOwn(nativeProgressStatuses, task.status)) return null;
        const content = ['failed', 'skipped'].includes(task.status) ? `${task.title} (${task.status})` : task.title;
        return { content, status: nativeProgressStatuses[task.status] };
      }),
      12
    );
  }
  const progressPath = input.Path;
  if (tool.name !== 'write_file' || !progressDirectory || typeof progressPath !== 'string' || dirname(progressPath) !== progressDirectory || !/^todos-[1-9]\d{0,5}\.json$/.test(basename(progressPath)) || input.Append) return null;
  let file;
  let todos;
  try {
    // agy reports the destination and masks the file contents in write events.
    file = await open(progressPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) return null;
    const { bytesRead, buffer } = await file.read({ buffer: Buffer.alloc(16_001) });
    if (bytesRead > 16_000) return null;
    todos = JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } catch {
    return null;
  } finally {
    await file?.close();
  }
  return normalizeProgress(todos, 50);
};

const asText = value => (typeof value === 'string' ? value : value?.message || (value ? JSON.stringify(value) : ''));
const tail = (current, value) => (current + value).slice(-16_384);
const goalMarker = /<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->/g;
const nativeGoalError = response => {
  const lastMarker = [...asText(response).matchAll(goalMarker)].at(-1)?.[1];
  if (lastMarker === 'COMPLETE') return null;
  if (lastMarker === 'CANCELLED') return `${toolLabel} goal was cancelled`;
  return `${toolLabel} ended without a goal completion marker`;
};

// Serialize native input by turn. The feedback monitor's write interface
// accepts user frames while a turn is busy, but agy expects the next frame
// only after the current result. The first frame always precedes feedback.
const openLiveInput = (stdin, handler, input) => {
  if (!stdin) throw new Error('Could not open Antigravity stdin');
  const queue = [];
  let sentTurns = 1;
  let closed = false;
  stdin.on('error', () => {}); // The native exit/result carries the failure.
  handler.markAiBusy();
  stdin.write(input);
  handler.attachToolStdin({
    get writableEnded() {
      return closed || stdin.writableEnded || stdin.destroyed;
    },
    write(frame) {
      const content = extractFrameText(frame);
      if (content !== null) queue.push(formatAntigravityFrame(content));
      return true;
    },
  });
  return {
    get sentTurns() {
      return sentTurns;
    },
    close() {
      if (closed) return;
      closed = true;
      handler.detachToolStdin();
      stdin.end();
    },
    async next() {
      await handler.markAiIdle();
      const frame = queue.shift();
      if (!frame) {
        this.close();
        return;
      }
      handler.markAiBusy();
      sentTurns++;
      stdin.write(frame);
    },
  };
};

// A successful solve plan is priced with its worker so each model is quoted only once.
export const runAntigravitySession = async ({ planningResult, pricingLog, ...options }) => {
  const result = await runAntigravityPhase(options);
  await applyAntigravityPricing(result, { model: options.argv?.model, planningResult, planModel: options.argv?.planModel, log: pricingLog ?? options.log ?? noop });
  return result;
};

const runAntigravityPhase = async ({ command, invocation, cwd, env = process.env, handler, argv = {}, log = noop, observeProgress = noop, createCommand }) => {
  const { args, input, format, nativeGoal } = invocation;
  const live = format === 'duplex' && handler;
  if (!createCommand) {
    await ensureUseM();
    ({ command: createCommand } = await globalThis.use('command-stream'));
  }
  assertRouterTaskAuthentication({ tool, cwd, env });
  const process = createCommand(command, args, { cwd, env: { ...env, ...ANTIGRAVITY_HEADLESS_ENV }, stdin: live ? 'pipe' : input, capture: false }).runner();
  const stream = streamWithRouterAuthenticationGuard({ command: process, tool, cwd, env, log });
  const iterator = stream[Symbol.asyncIterator]();
  const loopGuard = createToolCallLoopGuard({ log, limit: resolveRepeatedToolCallLimit({ argv }), stopSession: () => process.kill('SIGTERM') });
  const decoder = new StringDecoder('utf8');
  const scanner = createJsonStreamScanner();
  let diagnostics = '';
  let textOutput = '';
  let exitCode = null;
  let sessionId = argv.resume || null;
  const servedModel = isFormalAiModel(argv.model) ? FORMAL_AI_MODEL_ALIAS : null;
  let model = servedModel || antigravityModelId(argv.model) || 'auto';
  const usageTracker = createAntigravityUsageTracker();
  const observeModel = (id, source) => {
    if (typeof id !== 'string' || !id) return;
    model = servedModel || antigravityModelId(id);
    recordObservedModel({ modelId: model, requestedModel: argv.model, source });
  };
  let lastResult = null;
  let completedTurns = 0;
  let messageCount = 0;
  let toolUseCount = 0;
  const subAgentCalls = [];
  let liveInput;
  let completedStream = false;
  let routerRefusal;
  let goalError;

  const setSessionId = async id => {
    if (!id || id === sessionId) return;
    sessionId = id;
    await log(`📌 Session ID: ${id}`);
  };
  const consume = async (record, allowInput = true) => {
    if (record.type === 'text') {
      diagnostics = tail(diagnostics, record.value + '\n');
      return;
    }
    const event = record.value;
    if (event?.event === 'init') {
      await setSessionId(event.conversation_id);
      observeModel(event.init?.model, 'init');
      await observeProgress(event);
    } else if (event?.event === 'step_update') {
      const step = event.step_update;
      usageTracker.step(step);
      if (step?.state === 'DONE' || (step?.state === 'ERROR' && step.step_type === 'tool')) {
        if (step.step_type === 'agent_response') messageCount++;
        if (step.step_type === 'tool') toolUseCount++;
        const subagents = step.subagent_info?.subagents;
        if (Array.isArray(subagents)) {
          for (const agent of subagents) subAgentCalls.push({ type: agent.type_name || agent.role, description: agent.role || agent.type_name, sessionId: agent.conversation_id });
        }
        await loopGuard.observeEvent(event);
      }
      await observeProgress(event);
    }
    const result = event?.event === 'result' ? event.result : format === 'json' && event?.status ? event : null;
    if (result) {
      completedTurns++;
      lastResult = result;
      observeModel(result.model, 'result');
      usageTracker.result(result);
      await setSessionId(result.conversation_id);
      if (nativeGoal && completedTurns === 1 && result.status === 'SUCCESS') goalError = nativeGoalError(result.response);
      if (liveInput && allowInput) {
        if (result.status === 'SUCCESS' && !goalError) await liveInput.next();
        else liveInput.close();
      }
    }
  };

  try {
    const admission = await stream.first;
    // Register the stream before opening stdin so early stdout/exit cannot be lost.
    const pending = iterator.next();
    if (live && !admission) {
      pending.catch(() => {}); // Awaited below once stdin is attached.
      liveInput = openLiveInput(await process.streams.stdin, handler, input);
    }
    for (let next = await pending; !next.done; next = await iterator.next()) {
      const chunk = next.value;
      if (chunk.type === 'stdout') {
        const output = typeof chunk.data === 'string' ? chunk.data : decoder.write(chunk.data);
        await log(output, { stream: 'stdout' });
        if (format === 'text') textOutput = tail(textOutput, output);
        else for (const record of scanner.write(output)) await consume(record);
      } else if (chunk.type === 'stderr') {
        const output = chunk.data.toString();
        diagnostics = tail(diagnostics, output);
        await log(output, { stream: 'stderr' });
      } else if (chunk.type === 'exit') {
        exitCode = chunk.code;
      }
    }
    completedStream = true;
    if (format === 'text') textOutput = tail(textOutput, decoder.end());
    else {
      for (const record of [...scanner.write(decoder.end()), ...scanner.flush()]) await consume(record, false);
    }
  } catch (error) {
    if (error?.routerAuthViolation) throw error;
    diagnostics = tail(diagnostics, asText(error));
  } finally {
    liveInput?.close();
    if (!completedStream) {
      routerRefusal = await stream.close({ cancel: true });
      await iterator.return();
    }
  }

  if (routerRefusal) throw routerRefusal;
  if (nativeGoal && format === 'text' && exitCode === 0) goalError = nativeGoalError(textOutput);
  const success = !goalError && exitCode === 0 && (format === 'text' ? !!textOutput.trim() : lastResult?.status === 'SUCCESS' && completedTurns === (liveInput?.sentTurns ?? 1));
  const usage = usageTracker.totals();
  const resultModelUsage = usage ? { [model]: { modelName: model, ...usage, cacheCreationTokens: 0, costUSD: null } } : null;
  let errorMessage = success ? null : goalError || asText(lastResult?.error) || diagnostics.trim() || (lastResult ? `${toolLabel} ended with status ${lastResult.status}` : `${toolLabel} exited without completing the requested turn (exit code ${exitCode ?? 'unknown'})`);
  let quota = detectUsageLimit(errorMessage);
  if (!success && !quota.isUsageLimit && format === 'text') {
    quota = detectUsageLimit(textOutput);
    if (quota.isUsageLimit) errorMessage = textOutput.trim();
  }
  if (isRouterAuthGuardRequired(env) && /token has no managed-client binding/i.test(errorMessage)) {
    errorMessage += ' Configure a Gemini-capable Router with a scoped token authorized for inference on its Gemini route.';
  }
  let resultSummary = lastResult?.response || textOutput || null;
  if (nativeGoal && resultSummary) resultSummary = asText(resultSummary).replace(goalMarker, '').trim();
  return {
    success,
    sessionId,
    model,
    resultModelUsage,
    resultSummary,
    errorDuringExecution: !success,
    errorInfo: errorMessage ? { message: errorMessage, exitCode } : null,
    ...(quota.isUsageLimit ? { limitReached: true, limitResetTime: quota.resetTime, limitTimezone: quota.timezone } : {}),
    messageCount: messageCount || (lastResult?.response || textOutput ? 1 : 0),
    toolUseCount,
    subAgentCalls,
    completedTurns,
    sentTurns: liveInput?.sentTurns ?? 1,
    queuedFeedback: [],
  };
};

export const executeAntigravity = async params => runAutonomousTask('antigravity', params, runTask);

const runTask = async (params, taskEnv) => {
  const { argv, log, owner, repo, prNumber, tempDir, workspaceTmpDir, antigravityPath = defaultCommand(), formatAligned = (_icon, label, value) => `${label} ${value}` } = params;
  resetObservedModels();
  let toolWorkspace;
  let settingsDirectory;
  const makeWorkspace = async () => (toolWorkspace ??= await mkdtemp(join(tmpdir(), 'hive-agy-tools-')));
  try {
    if (argv.promptSubagentsViaAgentCommander) {
      try {
        await params.$`which start-agent`;
        argv.agentCommanderInstalled = true;
      } catch {
        argv.agentCommanderInstalled = false;
        await log('⚠️ agent-commander is unavailable. Antigravity can use its native subagents.');
      }
    }
    if (argv.useHandoff) {
      const { deployHandoffSkill } = await import('../../prompts/handoff-skill.mjs');
      await deployHandoffSkill({ tempDir, argv, log, $: params.$ });
    }
    if (argv.playwrightSkill) {
      const { deployPlaywrightSkill } = await import('../../playwright/skill.mjs');
      await deployPlaywrightSkill({ tempDir, argv, log, $: params.$ });
    }
    const { buildUserPrompt, buildSystemPrompt } = await import('../../prompts/codex.mjs');
    const combinedPrompt = [withTaskMemory(buildSystemPrompt(params)), buildUserPrompt({ ...params, promptTool: tool })].join('\n\n');
    const capability = await readAntigravityCapabilities(antigravityPath);
    const playwrightSettings = {};
    await prepareAntigravityPlaywright({ capability, argv, cwd: tempDir, settings: playwrightSettings, makeWorkspace });
    const projectedSettings = process.env.HIVE_MIND_PARENT_SESSION_ID && !argv.useRouter ? await readAntigravityConfig(join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')) : {};
    const invocationSettings = async (model, env, overrides) => {
      const provider = buildAntigravityProviderSettings({ model, env });
      const settings = { ...provider, ...projectedSettings, ...(isFormalAiModel(model) ? provider : {}), ...overrides };
      if (Object.keys(projectedSettings).length === 0) return { settings };
      settingsDirectory ??= await mkdtemp(join(tmpdir(), 'hive-agy-settings-'));
      const settingsFile = join(settingsDirectory, 'settings.json');
      await writeFile(settingsFile, JSON.stringify(settings), { mode: 0o600 });
      return { settingsFile };
    };
    const delivery = capability.format === 'duplex' ? 'stream-json stdin' : '--print argument';
    if (capability.format !== 'duplex' && argv.acceptIncommingCommentsAsInput) {
      const feedback = argv.autoRestartUntilMergeable === false ? 'Enable --auto-restart-until-mergeable to deliver new events after the session.' : 'The restart loop can deliver new events after the session.';
      await log(`⚠️ This version of agy accepts only one prompt per process. ${feedback}`, { level: 'warning' });
    }
    const resolveEnv = async model => {
      const formalAi = isFormalAiModel(model) && !argv.useRouter ? await resolveFormalAiToolExecution({ tool, model, toolPath: antigravityPath, workdir: tempDir, log, verbose: argv.verbose, prepareOnly: isPrepareOnly(argv) }) : null;
      return { ...process.env, ...formalAi?.env, ...buildGeolocationEnv(argv), ...taskEnv, ...(argv.useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) };
    };
    const fillQuotaReset = async (result, env) => {
      if (!result.limitReached || result.limitResetTime) return;
      const { getCachedAntigravityLimits } = await import('../../limits/index.mjs');
      const { usage } = await getCachedAntigravityLimits(argv.verbose, { env: { ...env, ANTIGRAVITY_PATH: antigravityPath } });
      result.limitResetTime =
        [usage?.currentSession, usage?.allModels]
          .filter(window => window?.percentage === 100 && window.resetsAt)
          .map(window => window.resetsAt)
          .sort()
          .at(-1) ?? null;
    };
    let planningResult;
    if (argv.planModel && !argv.resume) {
      const model = argv.planModel;
      const env = await resolveEnv(model);
      const settings = await invocationSettings(model, env, {
        allowNonWorkspaceAccess: false,
        toolPermission: 'request-review',
        permissions: { deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*/*)', 'unsandboxed(*)'] },
      });
      const prompt = `${combinedPrompt}\n\nPlan this work. Return the proposed steps for the execution worker. Do not make any changes or publish anything in this planning phase.`;
      const invocation = buildAntigravityInvocation({ capability, argv: { ...argv, model }, prompt, workspaceTmpDir, ...settings, planning: true });
      await log(`📋 Antigravity planning model: ${model}`);
      await logFinalPrompts({ log, tool: `${tool} (plan)`, prompts: [{ kind: 'combined', text: prompt, delivery }] });
      if (!isPrepareOnly(argv)) {
        planningResult = await runAntigravityPhase({ command: antigravityPath, invocation, cwd: tempDir, env, argv: { ...argv, model }, log });
        if (!planningResult.success) {
          await fillQuotaReset(planningResult, env);
          const error = planningResult.errorInfo?.message || 'The planning phase returned no result';
          await log(`❌ Antigravity planning failed: ${error}`, { level: 'error' });
          await applyAntigravityPricing(planningResult, { model, log });
          return { ...planningResult, sessionId: null };
        }
      }
    }
    let workerPrompt = planningResult?.resultSummary ? `${combinedPrompt}\n\nProposed plan from the planning phase:\n${planningResult.resultSummary}` : combinedPrompt;
    let progressMonitor;
    let progressDirectory;
    let unpublishedTodos;
    if (argv.workingSessionLiveProgress && !isPrepareOnly(argv)) {
      if (['duplex', 'stream-json'].includes(capability.format)) {
        progressMonitor = await initProgressMonitoring(argv, params);
        if (progressMonitor) {
          workerPrompt += '\n\nReport a live task list with update_steps at the start, as tasks change, and before your final reply. Send the full list each time.';
          if (capability.workspace) {
            progressDirectory = await makeWorkspace();
            workerPrompt += ` If update_steps is unavailable, use write_file to create a fresh JSON file for each update, starting with ${join(progressDirectory, 'todos-1.json')} and increasing the number for each update. Write a JSON array of task objects such as [{"content":"Review the requirements","status":"in_progress"}]. Use pending, in_progress, or completed for the file entries. These files are temporary and outside the repository.`;
          }
        }
      } else {
        await log('⚠️ Antigravity live progress requires an agy version with streamed JSON events.', { level: 'warning' });
      }
    }
    await logFinalPrompts({ log, tool, prompts: [{ kind: 'combined', text: workerPrompt, delivery }] });

    let retryCount = 0;
    const budget = createTransientRetryBudget();
    const progress = createRetryProgressObserver({
      tool,
      budget,
      argv,
      log,
      onRecovery: () => {
        retryCount = 0;
      },
    });
    for (;;) {
      const env = await resolveEnv(argv.model);
      // agy defaults to account login unless the invocation selects the API provider.
      const settings = await invocationSettings(argv.model, env, playwrightSettings);
      const invocation = buildAntigravityInvocation({ capability, argv, prompt: workerPrompt, workspaceTmpDir, toolWorkspace, ...settings });
      const displayArgs = invocation.args.map((arg, index) => {
        if (arg.startsWith('--print=')) return '--print=<prompt>';
        return invocation.args[index - 1] === '--settings' ? '<session settings>' : arg;
      });
      const fullCommand = `(cd ${shellQuote(tempDir)} && ${[antigravityPath, ...displayArgs].map(shellQuote).join(' ')}${invocation.input ? ' < <stream-json input>' : ''})`;
      const prepared = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
      if (prepared) return prepared;

      let interactiveHandler;
      if (argv.interactiveMode && owner && repo && prNumber) {
        const { createInteractiveHandler } = await import('../../github/comments/interactive-mode.mjs');
        interactiveHandler = createInteractiveHandler({ owner, repo, prNumber, log, verbose: argv.verbose, imageUploadEnabled: argv['interactive-image-upload'] !== false });
      } else if (argv.interactiveMode) {
        await log('⚠️ Interactive mode: Disabled - missing PR info (owner/repo/prNumber)', { verbose: true });
      }
      const handler = invocation.format === 'duplex' ? await setupBidirectionalHandler(params) : null;
      let result;
      let queuedFeedback;
      try {
        result = await runAntigravitySession({
          planningResult,
          command: antigravityPath,
          invocation,
          cwd: tempDir,
          env,
          handler,
          argv,
          log,
          observeProgress: async event => {
            progress.observe(event);
            await progress.flushLog();
            const todos = progressMonitor && (await readAntigravityProgress(event, progressDirectory));
            if (todos) {
              unpublishedTodos = (await progressMonitor.updateProgress(sanitizeObjectStrings(todos))) ? null : todos;
              return;
            }
            await interactiveHandler?.processAntigravityEvent(sanitizeObjectStrings(event));
          },
        });
        if (unpublishedTodos && (await progressMonitor.updateProgress(sanitizeObjectStrings(unpublishedTodos), true))) unpublishedTodos = null;
        if (interactiveHandler) {
          const modelUsage = Object.fromEntries(Object.entries(result.resultModelUsage ?? {}).map(([id, { modelInfo, ...usage }]) => [id, { ...usage, modelId: modelInfo?.canonical_model_id || modelInfo?.id || id, contextWindow: modelInfo?.limit?.context, knowledgeCutoff: modelInfo?.knowledge, cacheReadInputTokens: usage.cacheReadTokens }]));
          await interactiveHandler.processEvent(sanitizeObjectStrings({ type: 'result', tool, session_id: result.sessionId, is_error: !result.success, result: result.errorInfo?.message || result.resultSummary, modelUsage, num_turns: result.completedTurns, publicPricingEstimate: result.publicPricingEstimate, pricingInfo: result.pricingInfo }));
          await interactiveHandler.flush();
        }
      } finally {
        queuedFeedback = await finalizeBidirectionalHandler(handler, log);
      }
      result.queuedFeedback = queuedFeedback;
      if (result.success) return result;
      const error = result.errorInfo.message;
      // The restart loop owns feedback already delivered in a multi-turn
      // process. Retrying its original prompt here would replay an earlier turn.
      if (!result.limitReached && result.sentTurns === 1 && (await retryTransientFailure({ tool, retryableError: classifyRetryableError(error), sessionId: result.sessionId, argv, log, budget, retryCount, waitForRetryDelay: params.waitForRetryDelay }))) {
        retryCount++;
        continue;
      }
      await fillQuotaReset(result, env);
      await log(`❌ ${toolLabel}: ${error}`, { level: 'error' });
      if (/authentication required|not (?:logged|signed) in/i.test(error)) await log('   Run agy interactively to sign in or configure a Gemini API key.', { level: 'error' });
      return result;
    }
  } catch (error) {
    await log(`❌ ${toolLabel}: ${error.message}`, { level: 'error' });
    return { success: false, errorDuringExecution: !isPrepareOnly(argv), sessionId: argv.resume || null, errorInfo: { message: error.message }, routerAuthViolation: error.routerAuthViolation };
  } finally {
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true }).catch(error => log(`⚠️ Could not remove Antigravity's temporary settings: ${error.message}`));
    if (toolWorkspace) await rm(toolWorkspace, { recursive: true, force: true }).catch(error => log(`⚠️ Could not remove Antigravity's temporary tool workspace: ${error.message}`));
  }
};
