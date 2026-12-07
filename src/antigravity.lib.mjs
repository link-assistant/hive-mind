import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { finalizeBidirectionalHandler, setupBidirectionalHandler } from './bidirectional-interactive.lib.mjs';
import { isPrepareOnly, logPreparedToolCommand } from './formal-ai.lib.mjs';
import { isFormalAiModel } from './formal-ai-model.lib.mjs';
import { buildGeolocationEnv } from './geolocation-policy.lib.mjs';
import { createJsonStreamScanner } from './json-stream.lib.mjs';
import { extractFrameText, logFinalPrompts } from './prompt-log.lib.mjs';
import { assertRouterTaskAuthentication } from './router-auth-guard.lib.mjs';
import { streamWithRouterAuthenticationGuard } from './router-command-stream.lib.mjs';
import { shellQuote } from './shell-command.lib.mjs';
import { createToolCallLoopGuard, resolveRepeatedToolCallLimit } from './tool-call-loop-guard.lib.mjs';
import { classifyRetryableError, createTransientRetryBudget, retryTransientFailure } from './tool-retry.lib.mjs';
import { createRetryProgressObserver } from './tool-retry-progress.lib.mjs';
import { detectUsageLimit } from './usage-limit.lib.mjs';
import { ensureUseM } from './use-m-bootstrap.lib.mjs';

const execFileAsync = promisify(execFile);
const tool = 'antigravity';
const toolLabel = 'Antigravity CLI';
const defaultCommand = () => process.env.ANTIGRAVITY_PATH || 'agy';
const noop = async () => {};

export const formatAntigravityFrame = content => JSON.stringify({ event: 'user', message: { content } }) + '\n';

export const readAntigravityCapabilities = async (command = defaultCommand(), { run = execFileAsync } = {}) => {
  const { stdout, stderr } = await run(command, ['--help'], { timeout: 10_000 });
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

export const resolveAntigravityEffort = argv => {
  if (argv.think === 'ultra') return 'max';
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(argv.think)) return argv.think;
  const budget = Number(argv.thinkingBudget);
  if (!(budget > 0)) return null;
  if (budget <= 4_096) return 'low';
  if (budget <= 8_192) return 'medium';
  if (budget <= 16_384) return 'high';
  return budget <= 32_768 ? 'xhigh' : 'max';
};

export const buildAntigravityInvocation = ({ capability, argv, prompt, workspaceTmpDir, settings = {} }) => {
  if (!capability.format || !capability.permissionFlag) throw new Error('Update agy to a version with autonomous headless operation');
  const args = [capability.permissionFlag];
  if (argv.model && argv.model !== 'auto') args.push('--model', argv.model);
  const effort = resolveAntigravityEffort(argv);
  if (effort && capability.effort) args.push('--effort', effort);
  if (argv.resume) {
    if (!capability.resume) throw new Error('This version of agy does not support --conversation');
    args.push('--conversation', argv.resume);
  }
  if (workspaceTmpDir && capability.workspace) args.push('--add-dir', workspaceTmpDir);
  if (Object.keys(settings).length) {
    if (!capability.settings) throw new Error('This version of agy does not support per-run --settings');
    args.push('--settings', JSON.stringify(settings));
  }
  const format = capability.format;
  if (format === 'duplex') {
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json');
    return { args, input: formatAntigravityFrame(prompt), format };
  }
  if (format !== 'text') args.push('--output-format', format);
  args.push(`--print=${prompt}`);
  return { args, input: '', format };
};

const asText = value => (typeof value === 'string' ? value : value?.message || (value ? JSON.stringify(value) : ''));
const tail = (current, value) => (current + value).slice(-16_384);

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

export const runAntigravitySession = async ({ command, invocation, cwd, env, handler, argv = {}, log = noop, observeProgress = noop, createCommand }) => {
  const { args, input, format } = invocation;
  const live = format === 'duplex' && handler;
  if (!createCommand) {
    await ensureUseM();
    ({ command: createCommand } = await globalThis.use('command-stream'));
  }
  assertRouterTaskAuthentication({ tool, cwd, env });
  const process = createCommand(command, args, { cwd, env, stdin: live ? 'pipe' : input, capture: false }).runner();
  const stream = streamWithRouterAuthenticationGuard({ command: process, tool, cwd, env, log });
  const iterator = stream[Symbol.asyncIterator]();
  const loopGuard = createToolCallLoopGuard({ log, limit: resolveRepeatedToolCallLimit({ argv }), stopSession: () => process.kill('SIGTERM') });
  const decoder = new StringDecoder('utf8');
  const scanner = createJsonStreamScanner();
  let diagnostics = '';
  let textOutput = '';
  let exitCode = null;
  let sessionId = argv.resume || null;
  let model = argv.model || 'auto';
  let lastResult = null;
  let completedTurns = 0;
  let messageCount = 0;
  let toolUseCount = 0;
  const subAgentCalls = [];
  let liveInput;
  let completedStream = false;
  let routerRefusal;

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
      model = event.init?.model || model;
    } else if (event?.event === 'step_update') {
      const step = event.step_update;
      if (step?.state === 'DONE') {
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
      await setSessionId(result.conversation_id);
      if (liveInput && allowInput) {
        if (result.status === 'SUCCESS') await liveInput.next();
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
  const success = exitCode === 0 && (format === 'text' ? !!textOutput.trim() : lastResult?.status === 'SUCCESS' && completedTurns === (liveInput?.sentTurns ?? 1));
  const usage = lastResult?.usage;
  const resultModelUsage = usage
    ? {
        [model]: { modelName: model, inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, thinkingTokens: usage.thinking_tokens ?? 0, cacheReadTokens: usage.cache_read_tokens ?? 0, cacheCreationTokens: 0, costUSD: null },
      }
    : null;
  const errorMessage = success ? null : asText(lastResult?.error) || diagnostics.trim() || (lastResult ? `${toolLabel} ended with status ${lastResult.status}` : `${toolLabel} exited without completing the requested turn (exit code ${exitCode ?? 'unknown'})`);
  return {
    success,
    sessionId,
    model,
    resultModelUsage,
    resultSummary: lastResult?.response || textOutput || null,
    errorDuringExecution: !success,
    errorInfo: errorMessage ? { message: errorMessage, exitCode } : null,
    messageCount: messageCount || (lastResult?.response || textOutput ? 1 : 0),
    toolUseCount,
    subAgentCalls,
    completedTurns,
    queuedFeedback: [],
  };
};

export const executeAntigravity = async params => {
  const { argv, log, tempDir, workspaceTmpDir, antigravityPath = defaultCommand(), formatAligned = (_icon, label, value) => `${label} ${value}` } = params;
  try {
    if (isFormalAiModel(argv.model)) throw new Error('Formal AI does not currently expose an Antigravity-compatible provider');
    const { buildUserPrompt, buildSystemPrompt } = await import('./codex.prompts.lib.mjs');
    const combinedPrompt = [buildSystemPrompt(params), buildUserPrompt({ ...params, promptTool: tool })].join('\n\n');
    const capability = await readAntigravityCapabilities(antigravityPath);
    const env = { ...process.env, ...buildGeolocationEnv(argv), ...(argv.useRouter ? { HIVE_MIND_USE_ROUTER: '1' } : {}) };
    // A configured Gemini-compatible endpoint must actively select the API
    // provider. Otherwise agy will still select Google Account authentication.
    const settings = env.GEMINI_API_KEY && (env.GOOGLE_GEMINI_BASE_URL || argv.useRouter) ? { modelProvider: 'gemini' } : {};
    await logFinalPrompts({ log, tool, prompts: [{ kind: 'combined', text: combinedPrompt, delivery: capability.format === 'duplex' ? 'stream-json stdin' : '--print argument' }] });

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
      const invocation = buildAntigravityInvocation({ capability, argv, prompt: combinedPrompt, workspaceTmpDir, settings });
      const displayArgs = invocation.args.map(arg => (arg.startsWith('--print=') ? '--print=<prompt>' : arg));
      const fullCommand = `(cd ${shellQuote(tempDir)} && ${[antigravityPath, ...displayArgs].map(shellQuote).join(' ')}${invocation.input ? ' < <stream-json input>' : ''})`;
      const prepared = await logPreparedToolCommand({ argv, fullCommand, log, formatAligned });
      if (prepared) return prepared;

      const handler = invocation.format === 'duplex' ? await setupBidirectionalHandler(params) : null;
      let result;
      let queuedFeedback;
      try {
        result = await runAntigravitySession({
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
          },
        });
      } finally {
        queuedFeedback = await finalizeBidirectionalHandler(handler, log);
      }
      result.queuedFeedback = queuedFeedback;
      if (result.success) return result;
      const error = result.errorInfo.message;
      // The restart loop owns feedback already delivered in a multi-turn
      // process. Retrying its original prompt here would replay an earlier turn.
      if (result.completedTurns < 2 && (await retryTransientFailure({ tool, retryableError: classifyRetryableError(error), sessionId: result.sessionId, argv, log, budget, retryCount, waitForRetryDelay: params.waitForRetryDelay }))) {
        retryCount++;
        continue;
      }
      const limit = detectUsageLimit(error);
      await log(`❌ ${toolLabel}: ${error}`, { level: 'error' });
      if (/authentication required|not (?:logged|signed) in/i.test(error)) await log('   Run agy interactively to sign in or configure a Gemini API key.', { level: 'error' });
      return { ...result, limitReached: limit.isUsageLimit, limitResetTime: limit.resetTime };
    }
  } catch (error) {
    await log(`❌ ${toolLabel}: ${error.message}`, { level: 'error' });
    return { success: false, errorDuringExecution: !isPrepareOnly(argv), sessionId: argv.resume || null, errorInfo: { message: error.message }, routerAuthViolation: error.routerAuthViolation };
  }
};
