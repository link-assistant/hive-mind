import { formatTaskMemory } from '../prompts/memory-instruction.mjs';
import { currentCgroupMemory } from '../cli/solve/resource-sampling.mjs';
import { SECRET_TOOL_ENV_NAMES } from '../github/auth/tool-env-gh-auth.mjs';
import { DEFAULT_TOOL } from '../agents/default-tool.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveClaudeModelForExecution } from '../agents/claude/runtime/model-utils.mjs';
import { buildClaudePromptCacheEnv } from '../agents/claude/prompt-cache.mjs';
import { ORGANIZE_PLAN_SCHEMA } from '../prompts/organize.mjs';
import { resolveCodexReasoningEffort } from '../agents/codex/runtime/options.mjs';
import { resolveRuntimeCodexReasoningEffort } from '../agents/codex/runtime/reasoning.mjs';
import { getClaudeEnv, getThinkingLevelToTokens } from '../config/config.mjs';
import { logFinalPrompts } from '../logging/prompt-log.mjs';
import { buildAntigravityPlanningInvocation } from '../agents/antigravity/runtime.mjs';
import { resolveAntigravityEffort } from '../agents/antigravity/runtime.mjs';
import { isFormalAiModel } from '../formal-ai/model.mjs';
import { resolveFormalAiToolExecution } from '../formal-ai/index.mjs';
import { buildGeolocationEnv, withGeolocationPolicy } from '../prompts/geolocation-policy.mjs';
import { createJsonStreamScanner } from '../runtime/json-stream.mjs';

export const ORGANIZE_TOOLS = Object.freeze(['claude', 'agent', 'codex', 'opencode', 'gemini', 'qwen', 'antigravity']);

/** Remove credentials a planning subprocess could use to mutate GitHub. */
export function sanitizeOrganizationEnvironment(source = process.env, emptyGhConfigDir) {
  const env = { ...source, GH_CONFIG_DIR: emptyGhConfigDir };
  for (const name of [...SECRET_TOOL_ENV_NAMES, 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[name];
  return env;
}

/**
 * Produce argv without a shell. Every adapter runs in a read-only/planning mode
 * in an empty directory and receives no GitHub credentials.
 */
export function buildOrganizationInvocation({ tool, model, think = null, codexReasoningSettings = null, systemPrompt, userPrompt, tempDir, baseEnv = process.env }) {
  const systemFile = join(tempDir, 'system-prompt.txt');
  const schemaFile = join(tempDir, 'plan-schema.json');
  const outputFile = join(tempDir, 'last-message.json');
  const emptyGhConfig = join(tempDir, 'empty-gh');
  const env = sanitizeOrganizationEnvironment(baseEnv, emptyGhConfig);

  think ??= 'default';
  if (think === 'auto' && !['claude', 'codex'].includes(tool)) throw new Error(`--think auto is not supported by ${tool}`);
  switch (tool) {
    case 'antigravity':
      return buildAntigravityPlanningInvocation({ model, userPrompt, schema: ORGANIZE_PLAN_SCHEMA, env: { ...env, ...buildGeolocationEnv() }, effort: resolveAntigravityEffort({ model, think }) });
    case 'claude': {
      Object.assign(env, buildClaudePromptCacheEnv(env));
      const thinkingEnv = getClaudeEnv({ model, thinkLevel: think, thinkingBudget: getThinkingLevelToTokens()[think] });
      const effort = think ? thinkingEnv.CLAUDE_CODE_EFFORT_LEVEL : null;
      delete env.MAX_THINKING_TOKENS;
      delete env.CLAUDE_CODE_EFFORT_LEVEL;
      if (think && thinkingEnv.MAX_THINKING_TOKENS !== undefined) env.MAX_THINKING_TOKENS = thinkingEnv.MAX_THINKING_TOKENS;
      const args = ['--print', '--output-format', 'json', '--model', model, '--system-prompt-file', systemFile, '--json-schema', JSON.stringify(ORGANIZE_PLAN_SCHEMA), '--safe-mode', '--restricted', '--strict-mcp-config', '--permission-mode', 'plan', '--permission-prompts', 'none', '--no-session-persistence'];
      if (effort) args.push('--effort', effort);
      return { command: 'claude', args, input: userPrompt, env };
    }
    case 'agent':
      return {
        command: 'agent',
        args: ['--output-format', 'json', '--model', model, '--system-message-file', systemFile, '--read-only', '--disable-tools', 'bash,edit,write,multiedit,patch,webfetch,read,glob,grep,list,task,todowrite', '--permission-mode', 'readonly', '--no-always-accept-stdin', '--no-interactive'],
        input: userPrompt,
        env,
      };
    case 'codex': {
      // Organization planning keeps delegation disabled and caps its effort at xhigh.
      const planningThink = ['ultra', 'max', 'persistent'].includes(think) ? 'xhigh' : think;
      const { reasoningEffort: effort } = codexReasoningSettings ?? resolveCodexReasoningEffort({ model, think: planningThink }, { maxEffort: 'xhigh' });
      if (['max', 'ultra', 'persistent'].includes(effort)) throw new Error(`Organization planning does not support ${effort} reasoning effort`);
      const args = ['exec', '--model', model, '--output-schema', schemaFile, '--output-last-message', outputFile, '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config', '-c', 'default_permissions="organize-classifier"', '-c', 'permissions.organize-classifier.filesystem={":root"="deny"}', '-c', 'permissions.organize-classifier.network.enabled=false', '-c', 'shell_environment_policy.inherit="none"', '-c', 'web_search="disabled"', '--skip-git-repo-check', '-C', tempDir];
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      return { command: 'codex', args, input: `<TRUSTED_SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</TRUSTED_SYSTEM_INSTRUCTIONS>\n${userPrompt}`, outputFile, env };
    }
    case 'qwen':
      return {
        command: 'qwen',
        args: ['--model', model, '--output-format', 'json', '--approval-mode', 'plan', '--max-tool-calls', '0', '--safe-mode', '--system-prompt', systemPrompt, '--json-schema', `@${schemaFile}`],
        input: userPrompt,
        env,
      };
    case 'gemini':
      return {
        command: 'gemini',
        args: ['--model', model, '--output-format', 'json', '--approval-mode', 'plan', '--sandbox', '--admin-policy', join(tempDir, 'gemini-deny-tools.toml')],
        input: `<TRUSTED_SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</TRUSTED_SYSTEM_INSTRUCTIONS>\n${userPrompt}`,
        env,
      };
    case 'opencode':
      return {
        command: 'opencode',
        args: ['run', '--format', 'json', '--model', model],
        input: `<TRUSTED_SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</TRUSTED_SYSTEM_INSTRUCTIONS>\n${userPrompt}`,
        env,
      };
    default:
      throw new Error(`Unsupported organization tool "${tool}". Supported tools: ${ORGANIZE_TOOLS.join(', ')}`);
  }
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > options.maxBuffer) child.kill('SIGTERM');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (stderr.length > options.maxBuffer) child.kill('SIGTERM');
    });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(options.input);
  });
}

function parseBalancedObject(text) {
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < text.length; index++) {
      const character = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '{') depth++;
      else if (character === '}' && --depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          break;
        }
      }
    }
  }
  return null;
}

function findPlan(value, seen = new Set()) {
  if (!value || seen.has(value)) return null;
  if (typeof value === 'string') {
    try {
      return findPlan(JSON.parse(value), seen);
    } catch {
      return findPlan(parseBalancedObject(value), seen);
    }
  }
  if (typeof value !== 'object') return null;
  seen.add(value);
  if (!Array.isArray(value) && Array.isArray(value.issues)) return value;
  const preferred = ['result', 'content', 'message', 'text', 'output', 'response', 'structured_output'];
  for (const key of preferred) {
    const found = findPlan(value[key], seen);
    if (found) return found;
  }
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index--) {
      const found = findPlan(value[index], seen);
      if (found) return found;
    }
  }
  return null;
}

export function parseOrganizationClassifierOutput(output) {
  const text = String(output || '').trim();
  if (!text) throw new Error('Organization classifier returned no output');
  let found = findPlan(text);
  if (!found && text.includes('\n')) {
    const lines = text.split('\n').filter(Boolean);
    for (let index = lines.length - 1; index >= 0 && !found; index--) found = findPlan(lines[index]);
  }
  if (!found) throw new Error('Organization classifier did not return the required JSON plan');
  return found;
}

/**
 * PR #4083 feedback: describe the exact prompts one classifier invocation
 * sends, so they can be printed in full. Codex, Gemini and OpenCode receive one
 * combined message on stdin; the other tools receive the user prompt on stdin
 * and the system prompt through a file or an argument.
 */
export function describeOrganizationPrompts({ tool, invocation, prompts, tempDir }) {
  const systemFile = join(tempDir, 'system-prompt.txt');
  if (tool === 'antigravity') {
    return [
      { kind: 'system', text: withGeolocationPolicy(prompts.system), delivery: 'workspace AGENTS.md' },
      { kind: 'user', text: prompts.user, delivery: 'stream-json stdin' },
    ];
  }
  if (['codex', 'gemini', 'opencode'].includes(tool)) {
    const entries = [{ kind: 'combined', text: invocation.input, delivery: 'stdin' }];
    if (tool === 'opencode') entries.push({ kind: 'system', text: prompts.system, delivery: `the opencode.json instructions file ${systemFile}` });
    return entries;
  }
  const systemDelivery = tool === 'qwen' ? 'the --system-prompt argument' : `the system prompt file ${systemFile}`;
  return [
    { kind: 'user', text: invocation.input, delivery: 'stdin', keepEmpty: true },
    { kind: 'system', text: prompts.system, delivery: systemDelivery },
  ];
}

/** Run one classification chunk. This function has no GitHub client or token. */
export async function runOrganizationClassifier({ prompts: original, tool = DEFAULT_TOOL, model = null, think = null, run = runProcess, log = null }) {
  const prompts = { ...original, system: formatTaskMemory(original.system, process.env.HIVE_MIND_PARENT_SESSION_ID ? await currentCgroupMemory() : null) };
  const normalizedTool = String(tool || DEFAULT_TOOL).toLowerCase();
  if (!ORGANIZE_TOOLS.includes(normalizedTool)) throw new Error(`Unsupported organization tool "${normalizedTool}". Supported tools: ${ORGANIZE_TOOLS.join(', ')}`);
  const { resolveRuntimeDefaultModel, validateRuntimeModelName } = await import('../../models/index.mjs');
  // The Codex planning command runs with --ignore-user-config.
  const modelOptions = { codexProvider: null, log, think };
  const selectedModel = model || (await resolveRuntimeDefaultModel(normalizedTool, modelOptions));
  const validation = await validateRuntimeModelName(selectedModel, normalizedTool, modelOptions);
  if (!validation.valid) throw new Error(validation.message);
  if (validation.warning) await (log ?? console.warn)(validation.warning, { level: 'warn' });
  const mappedModel = normalizedTool === 'claude' ? await resolveClaudeModelForExecution(selectedModel) : validation.mappedModel;

  const tempDir = await mkdtemp(join(tmpdir(), 'hive-organize-'));
  let formalAi;
  try {
    await mkdir(join(tempDir, 'empty-gh'), { mode: 0o700 });
    await writeFile(join(tempDir, 'system-prompt.txt'), prompts.system, { mode: 0o600 });
    await writeFile(join(tempDir, 'plan-schema.json'), JSON.stringify(ORGANIZE_PLAN_SCHEMA), { mode: 0o600 });
    await writeFile(join(tempDir, 'opencode.json'), JSON.stringify({ permission: { '*': 'deny' }, instructions: [join(tempDir, 'system-prompt.txt')] }), { mode: 0o600 });
    await writeFile(join(tempDir, 'gemini-deny-tools.toml'), '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n', { mode: 0o600 });
    const codexReasoningSettings = normalizedTool === 'codex' ? await resolveRuntimeCodexReasoningEffort({ model: mappedModel, think: ['ultra', 'max', 'persistent'].includes(think) ? 'xhigh' : think }, { maxEffort: 'xhigh' }) : null;
    if (normalizedTool === 'antigravity' && isFormalAiModel(mappedModel)) {
      formalAi = await resolveFormalAiToolExecution({ tool: normalizedTool, model: mappedModel, toolPath: process.env.ANTIGRAVITY_PATH || 'agy', workdir: tempDir, log: log ?? undefined });
    }
    if (normalizedTool === 'antigravity') await writeFile(join(tempDir, 'AGENTS.md'), withGeolocationPolicy(prompts.system), { mode: 0o600 });
    const invocation = buildOrganizationInvocation({ tool: normalizedTool, model: mappedModel, think, codexReasoningSettings, systemPrompt: prompts.system, userPrompt: prompts.user, tempDir, baseEnv: { ...process.env, ...formalAi?.env } });
    await logFinalPrompts({ log, tool: `${normalizedTool} (organize)`, prompts: describeOrganizationPrompts({ tool: normalizedTool, invocation, prompts, tempDir }) });
    const result = await run(invocation.command, invocation.args, { cwd: tempDir, env: invocation.env, input: invocation.input, maxBuffer: 64 * 1024 * 1024 });
    if (result.code !== 0) throw new Error(`Organization classifier (${normalizedTool}) exited with code ${result.code}`);
    let output = result.stdout;
    if (normalizedTool === 'antigravity') {
      const scanner = createJsonStreamScanner();
      const terminal = [...scanner.write(output ?? ''), ...scanner.flush()].findLast(record => record.type === 'json' && record.value?.event === 'result')?.value.result;
      if (terminal?.status !== 'SUCCESS') throw new Error(terminal?.error || 'Antigravity organization classifier returned no successful result');
      output = JSON.stringify(terminal);
    }
    if (invocation.outputFile) {
      try {
        output = await readFile(invocation.outputFile, 'utf8');
      } catch {
        // Fall back to stdout for older CLI versions.
      }
    }
    return parseOrganizationClassifierOutput(output);
  } finally {
    try {
      await formalAi?.stop?.();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
