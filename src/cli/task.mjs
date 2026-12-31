#!/usr/bin/env node
import '../lib/docker/isolation/task-exec.mjs';
import { issueUrlFor, selectCliTarget } from '../lib/git-hosting/context.mjs';
import { SHARE_GEOLOCATION_OPTION } from '../lib/prompts/geolocation-policy.mjs';
import { promptText } from '../lib/prompts/prompt-text.mjs';
import { logFinalPrompts } from '../lib/logging/prompt-log.mjs';

import crypto from 'crypto';
import path from 'path';
// Issue #3552: the shared runner retries every gh call through the one GitHub retry loop.
import { runCommand } from '../lib/github/fix/github.mjs';
import { bindSplitSource, fetchIssue, publishSplit, recoverSplitTasks, splitSource } from '../lib/github/task/children.mjs';
import { promises as fs } from 'fs';
import { buildStartAgentArgs, resolveStartAgentCommand } from '../lib/cli/tasks/agent-command.mjs';
import { openTaskCheckpoint } from '../lib/cli/tasks/checkpoint.mjs';
import { parseTaskArguments } from '../lib/cli/tasks/config.mjs';
import { resolveRuntimeDefaultModel, validateRuntimeModelName } from '../models/index.mjs';
import { buildTaskSplitPrompt, buildTaskSplitSystemPrompt, extractTaskSplitJson, normalizeSplitTasks, parseParentSplitSection, parseTaskIssueUrl } from '../lib/github/task/split.mjs';
import { setupStdioLogInterceptor } from '../lib.mjs';
import { sanitizeCredentialText } from '../lib/logging/sanitize/credential-sanitization-core.mjs';
import { planTaskWithAntigravity } from '../lib/agents/antigravity/planning.mjs';

setupStdioLogInterceptor();

const earlyArgs = process.argv.slice(2);

if (earlyArgs.includes('--version')) {
  const { getVersion } = await import('../lib/version/index.mjs');
  try {
    console.log(await getVersion());
  } catch {
    console.error('Error: Unable to determine version');
    process.exit(1);
  }
  process.exit(0);
}

if (earlyArgs.length === 0 || earlyArgs.includes('--help') || earlyArgs.includes('-h')) {
  console.log('Usage: task.mjs <task-description> [options]');
  console.log('\nOptions:');
  console.log('  --version          Show version number');
  console.log('  --help, -h         Show help');
  console.log('  --clarify          Enable clarification mode [default: true]');
  console.log('  --decompose        Enable decomposition mode [default: true]');
  console.log('  --only-clarify     Only run clarification mode');
  console.log('  --only-decompose   Only run decomposition mode');
  console.log('  --split            Split a GitHub, GitLab or Bitbucket issue into smaller issues');
  console.log('  --split-count      Number of issues to split into [default: 2]');
  console.log('  --tool             AI tool for read-only mode (claude, codex, opencode, agent, qwen, gemini, antigravity) [default: codex]');
  console.log('  --model, -m        Model to use');
  console.log('  --isolation        Isolation mode [default: docker]');
  console.log('  --use-router       [EXPERIMENTAL] Route model traffic through the hive-mind-router sidecar');
  console.log('  --no-tool-update   Skip the agentic CLI version check before starting');
  console.log('  --dry-run          Print split output without creating issues');
  console.log(`  --share-geolocation ${SHARE_GEOLOCATION_OPTION.description}`);
  console.log('  --verbose, -v      Enable verbose logging');
  console.log('  --output-format    Output format (text or json) [default: text]');
  process.exit(earlyArgs.length === 0 ? 1 : 0);
}

let argv;
try {
  argv = parseTaskArguments(process.argv);
} catch (error) {
  console.error(error.message || String(error));
  process.exit(1);
}

// Initialize i18n based on --language / --ui-language / --work-language
const { initI18n } = await import('../lib/i18n/i18n.mjs');
await initI18n({
  language: argv.language,
  uiLanguage: argv.uiLanguage,
  workLanguage: argv.workLanguage,
});

const taskInput = argv['task-input'] || argv.taskInput || argv._[0];
selectCliTarget(taskInput);
let selectedModel;

const scriptDir = path.dirname(process.argv[1]);
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const logFile = path.join(scriptDir, `task-${timestamp}.log`);

async function log(message, options = {}) {
  const { level = 'info', verbose = false } = options;
  if (verbose && !argv.verbose) return;
  const sanitizedMessage = sanitizeCredentialText(message);
  await fs
    .appendFile(logFile, `[${new Date().toISOString()}] [${level.toUpperCase()}] ${sanitizedMessage}\n`, { mode: 0o600 })
    .then(() => fs.chmod(logFile, 0o600))
    .catch(() => {});
  if (level === 'error') console.error(sanitizedMessage);
  else if (level === 'warning' || level === 'warn') console.warn(sanitizedMessage);
  else console.log(sanitizedMessage);
}

function formatAligned(icon, label, value, indent = 0) {
  const spaces = ' '.repeat(indent);
  const labelWidth = 25 - indent;
  return `${spaces}${icon} ${label.padEnd(labelWidth)} ${value || ''}`;
}

function buildScreenName(issue) {
  const base = issue ? `task-split-${issue.owner.replaceAll('/', '-')}-${issue.repo}-${issue.number}` : 'task-agent';
  return `${base}-${crypto.randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9_.-]/g, '-');
}

async function runAgentPrompt(prompt, systemPrompt, issue = null) {
  if (argv.tool === 'antigravity') return planTaskWithAntigravity({ argv, model: selectedModel, prompt, systemPrompt, screenName: argv.screenName || buildScreenName(issue), log });
  const startAgent = await resolveStartAgentCommand({ runCommand });
  if (!startAgent) {
    throw new Error('agent-commander start-agent binary not found. Run npm install so the agent-commander dependency is available, or install start-agent on PATH.');
  }

  const args = buildStartAgentArgs({
    tool: argv.tool,
    workingDirectory: process.cwd(),
    prompt,
    systemPrompt,
    model: selectedModel,
    isolation: argv.isolation,
    screenName: argv.isolation === 'screen' ? argv.screenName || buildScreenName(issue) : null,
    verbose: argv.verbose,
    shareGeolocation: argv.shareGeolocation,
  });

  await log(`Running agent-commander with tool=${argv.tool}, model=${selectedModel}, isolation=${argv.isolation}, readOnly=true`, { verbose: true });
  // PR #4083 feedback: log the exact prompts start-agent receives (after the geolocation policy is appended).
  const argValue = flag => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : '');
  await logFinalPrompts({
    log,
    tool: `${argv.tool} (start-agent)`,
    prompts: [
      { kind: 'user', text: argValue('--prompt'), delivery: 'the start-agent --prompt argument', keepEmpty: true },
      { kind: 'system', text: argValue('--system-prompt'), delivery: 'the start-agent --system-prompt argument' },
    ],
  });
  const result = await runCommand(startAgent, args);
  const output = `${result.stdout?.toString() || ''}${result.stderr?.toString() ? `\n${result.stderr}` : ''}`.trim();
  if (result.code !== 0) {
    throw new Error(output || `start-agent exited with code ${result.code}`);
  }
  return output;
}

let checkpoint;
const step = (key, operation) => (checkpoint ? checkpoint.step(key, operation) : operation());

async function runSplitMode() {
  const parsedIssue = parseTaskIssueUrl(taskInput);
  if (!parsedIssue.valid) {
    throw new Error(parsedIssue.error || 'Invalid issue URL');
  }

  const parentIssue = await fetchIssue(parsedIssue);
  // Issue #3684: a parent with the split section was split by an earlier run;
  // splitting it again would file and link a second set of child issues.
  const source = splitSource(parentIssue);
  const existingSplit = parseParentSplitSection(source.body);
  if (existingSplit && !checkpoint?.state.split) {
    await log(`♻️  #${parentIssue.number} was already split into ${existingSplit.length} task(s) by an earlier run; nothing to do (remove its "Split Tasks" section to split it again)`);
    const existingIssues = existingSplit.map(issue => ({ ...issue, url: issueUrlFor(parentIssue.owner, parentIssue.repo, issue.number) }));
    return { parentIssue, tasks: [], createdIssues: [], existingIssues, alreadySplit: true, dryRun: Boolean(argv.dryRun) };
  }
  if (!existingSplit) await bindSplitSource(parentIssue, checkpoint);
  const tasks = await step('split', async () => {
    const recovered = await recoverSplitTasks(parentIssue, argv.splitCount);
    if (recovered) return recovered;
    const prompt = buildTaskSplitPrompt({ issue: { ...parentIssue, body: source.body }, splitCount: argv.splitCount });
    const output = await runAgentPrompt(prompt, buildTaskSplitSystemPrompt(), parentIssue);
    return normalizeSplitTasks(extractTaskSplitJson(output), argv.splitCount, { strict: true });
  });

  if (argv.dryRun) {
    return {
      parentIssue,
      tasks,
      createdIssues: [],
      dryRun: true,
    };
  }

  const createdIssues = await publishSplit(parentIssue, tasks, { log, checkpoint });

  return {
    parentIssue,
    tasks,
    createdIssues,
    dryRun: false,
  };
}

async function runClarifyOrDecomposeMode() {
  const results = {
    task: taskInput,
    timestamp: new Date().toISOString(),
    clarification: null,
    decomposition: null,
  };

  if (argv.clarify) {
    const prompt = promptText('prompt.templates.task.runClarifyOrDecomposeMode.text1', { taskInput: String(taskInput) });
    results.clarification = await step('clarification', () => runAgentPrompt(prompt, promptText('prompt.system.templates.task.runClarifyOrDecomposeMode.text2')));
  }

  if (argv.decompose) {
    const prompt = promptText('prompt.templates.task.runClarifyOrDecomposeMode.text4', { taskInput: String(taskInput), value2: String(results.clarification ? promptText('prompt.templates.task.runClarifyOrDecomposeMode.text3', { value1: String(results.clarification) }) : '') });
    results.decomposition = await step('decomposition', () => runAgentPrompt(prompt, promptText('prompt.system.templates.task.runClarifyOrDecomposeMode.text5')));
  }

  return results;
}

try {
  await fs.writeFile(logFile, `# Task Log - ${new Date().toISOString()}\n\n`, { mode: 0o600 });
  await fs.chmod(logFile, 0o600);
  await log(`📁 Log file: ${logFile}`);
  await log('\n🎯 Task Processing Started');
  await log(formatAligned('📝', 'Task input:', taskInput));
  await log(formatAligned('🛠', 'Tool:', argv.tool));
  await log(formatAligned('🔒', 'Isolation:', argv.isolation));
  await log(formatAligned('✂️', 'Split mode:', argv.split ? `enabled (count: ${argv.splitCount})` : 'disabled'));

  const { isAgentConfigAutoRepairEnabled, runAgentConfigAudit } = await import('../lib/agents/config/audit.mjs');
  await runAgentConfigAudit({ tool: argv.tool, env: process.env, autoRepair: !argv.dryRun && isAgentConfigAutoRepairEnabled({ argv }), requireClean: !argv.dryRun, log, verbose: argv.verbose });

  // Issue #2202 (R6): refresh the agentic CLI before the run drives it, for the
  // same reason /solve does — and, for the same reason, not on a dry run, which
  // drives no CLI at all. Never fatal: a registry outage must not cost the
  // operator their task.
  if (!argv.dryRun && argv.toolUpdate !== false) {
    const { describeFreshnessResult, ensureAgenticCliFreshness } = await import('../lib/agents/cli/agentic-cli-freshness.mjs');
    const freshness = await ensureAgenticCliFreshness({ tools: [argv.tool], verbose: argv.verbose, log: message => log(message, { verbose: true }), ignoreTasks: argv.split ? [taskInput] : [] });
    const freshnessLine = describeFreshnessResult(freshness);
    if (freshnessLine) await log(`🔄 ${freshnessLine}`);
  }

  const { readConfiguredProviderModel } = await import('../lib/agents/tools/runtime/provider-projection.mjs');
  const modelOptions = { useRouter: argv.useRouter === true };
  modelOptions.configuredModel = await readConfiguredProviderModel(argv.tool, modelOptions);
  selectedModel = argv.model || (argv.tool === 'codex' ? 'default' : modelOptions.configuredModel || (await resolveRuntimeDefaultModel(argv.tool, { ...modelOptions, log })));
  const validation = await validateRuntimeModelName(selectedModel, argv.tool, modelOptions);
  if (!validation.valid) throw new Error(validation.message);
  if (validation.warning) await log(validation.warning, { level: 'warn' });
  if (['codex', 'antigravity'].includes(argv.tool)) selectedModel = validation.mappedModel;
  await log(formatAligned('🤖', 'Model:', selectedModel));

  if (!argv.dryRun) checkpoint = await openTaskCheckpoint(earlyArgs, { log });
  const result = argv.split ? await runSplitMode() : await runClarifyOrDecomposeMode();

  if (argv.outputFormat === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else if (argv.split) {
    if (result.alreadySplit) {
      console.log('\nAlready split into:');
      result.existingIssues.forEach(issue => console.log(`- #${issue.number} ${issue.url}`));
    } else if (result.dryRun) {
      console.log('\nPlanned split issues:');
      result.tasks.forEach((task, index) => console.log(`${index + 1}. ${task.title}`));
    } else {
      console.log('\nCreated split issues:');
      result.createdIssues.forEach(issue => console.log(`- #${issue.number} ${issue.url}`));
    }
  } else {
    if (result.clarification) console.log(`\nClarification Results:\n${result.clarification}`);
    if (result.decomposition) console.log(`\nDecomposition Results:\n${result.decomposition}`);
  }

  await checkpoint?.finish();
  await log('\n🎉 Task processing completed successfully');
} catch (error) {
  await log(`❌ Error processing task: ${error.message}`, { level: 'error' });
  process.exit(1);
}
