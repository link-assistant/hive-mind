#!/usr/bin/env node
import { SHARE_GEOLOCATION_OPTION } from './geolocation-policy.lib.mjs';
import { promptText } from './prompt-text.lib.mjs';
import { logFinalPrompts } from './prompt-log.lib.mjs';

import crypto from 'crypto';
import path from 'path';
// Issue #3552: the shared runner retries every gh call through the one GitHub retry loop.
import { commandOutput, runCommand } from './fix.github.lib.mjs';
import { createTaskIssue } from './task.issue-creation.lib.mjs';
import { promises as fs } from 'fs';
import { buildStartAgentArgs, resolveStartAgentCommand } from './task.agent-command.lib.mjs';
import { parseTaskArguments } from './task.config.lib.mjs';
import { resolveRuntimeDefaultModel, validateRuntimeModelName } from './models/index.mjs';
import { appendOrReplaceParentSplitSection, buildAddSubIssueApiArgs, buildIssueRestIdApiArgs, buildTaskSplitPrompt, buildTaskSplitSystemPrompt, extractTaskSplitJson, formatChildIssueBody, normalizeSplitTasks, parseParentSplitSection, parseTaskIssueUrl } from './task.split.lib.mjs';
import { setupStdioLogInterceptor } from './lib.mjs';
import { sanitizeCredentialText } from './credential-sanitization-core.lib.mjs';
import { sanitizeForPublication } from './token-sanitization.lib.mjs';
import { planTaskWithAntigravity } from './antigravity-planning.lib.mjs';

setupStdioLogInterceptor();

const earlyArgs = process.argv.slice(2);

if (earlyArgs.includes('--version')) {
  const { getVersion } = await import('./version.lib.mjs');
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
  console.log('  --split            Split a GitHub issue into smaller issues');
  console.log('  --split-count      Number of issues to split into [default: 2]');
  console.log('  --tool             AI tool for read-only mode (claude, codex, opencode, agent, qwen, gemini, antigravity) [default: claude]');
  console.log('  --model, -m        Model to use');
  console.log('  --isolation        Isolation mode [default: docker]');
  console.log('  --use-router       [EXPERIMENTAL] Route model traffic through the hive-mind-router sidecar');
  console.log('  --no-tool-update   Skip the agentic CLI version check before starting');
  console.log('  --dry-run          Print split output without creating GitHub issues');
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
const { initI18n } = await import('./i18n.lib.mjs');
await initI18n({
  language: argv.language,
  uiLanguage: argv.uiLanguage,
  workLanguage: argv.workLanguage,
});

const taskInput = argv['task-input'] || argv.taskInput || argv._[0];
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
  const base = issue ? `task-split-${issue.owner}-${issue.repo}-${issue.number}` : 'task-agent';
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

async function fetchIssue(issue) {
  const issueJson = await commandOutput(runCommand, 'gh', ['issue', 'view', String(issue.number), '--repo', `${issue.owner}/${issue.repo}`, '--json', 'title,body,number,url,labels']);
  const data = JSON.parse(issueJson);
  return {
    owner: issue.owner,
    repo: issue.repo,
    number: data.number,
    url: data.url,
    title: data.title,
    body: data.body || '',
    labels: Array.isArray(data.labels) ? data.labels.map(label => label.name).filter(Boolean) : [],
  };
}

async function fetchIssueRestId(issue) {
  const id = Number(await commandOutput(runCommand, 'gh', buildIssueRestIdApiArgs(issue)));
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Could not resolve REST id for issue #${issue.number}`);
  }
  return id;
}

async function createChildIssue(parentIssue, task, index, splitCount) {
  // createTaskIssue sanitizes title and body, retries transient failures and
  // never retries into a duplicate (issues #3326, #3552).
  const created = await createTaskIssue({
    repository: { owner: parentIssue.owner, repo: parentIssue.repo, fullName: `${parentIssue.owner}/${parentIssue.repo}` },
    title: task.title,
    body: formatChildIssueBody({ parentIssue, task, index, splitCount }),
    labels: parentIssue.labels,
  });
  const restId = await fetchIssueRestId(created);
  return {
    owner: created.owner,
    repo: created.repo,
    number: created.number,
    restId,
    url: created.url,
    title: task.title,
  };
}

async function linkChildIssue(parentIssue, childIssue) {
  await commandOutput(runCommand, 'gh', buildAddSubIssueApiArgs({ parentIssue, subIssueId: childIssue.restId }));
}

async function updateParentIssue(parentIssue, childIssues) {
  const body = appendOrReplaceParentSplitSection(parentIssue.body, childIssues);
  const safeBody = await sanitizeForPublication(body);
  await commandOutput(runCommand, 'gh', ['issue', 'edit', String(parentIssue.number), '--repo', `${parentIssue.owner}/${parentIssue.repo}`, '--body', safeBody]);
  const childList = childIssues.map(issue => `- #${issue.number} ${issue.title}`).join('\n');
  const safeComment = await sanitizeForPublication(`Split into ${childIssues.length} tasks:\n\n${childList}`);
  await commandOutput(runCommand, 'gh', ['issue', 'comment', String(parentIssue.number), '--repo', `${parentIssue.owner}/${parentIssue.repo}`, '--body', safeComment]);
}

async function runSplitMode() {
  const parsedIssue = parseTaskIssueUrl(taskInput);
  if (!parsedIssue.valid) {
    throw new Error(parsedIssue.error || 'Invalid GitHub issue URL');
  }

  const parentIssue = await fetchIssue(parsedIssue);
  // Issue #3684: a parent with the split section was split by an earlier run;
  // splitting it again would file and link a second set of child issues.
  const existingSplit = parseParentSplitSection(parentIssue.body);
  if (existingSplit) {
    await log(`♻️  #${parentIssue.number} was already split into ${existingSplit.length} task(s) by an earlier run; nothing to do (remove its "Split Tasks" section to split it again)`);
    const existingIssues = existingSplit.map(issue => ({ ...issue, url: `https://github.com/${parentIssue.owner}/${parentIssue.repo}/issues/${issue.number}` }));
    return { parentIssue, tasks: [], createdIssues: [], existingIssues, alreadySplit: true, dryRun: Boolean(argv.dryRun) };
  }
  const prompt = buildTaskSplitPrompt({ issue: parentIssue, splitCount: argv.splitCount });
  const output = await runAgentPrompt(prompt, buildTaskSplitSystemPrompt(), parentIssue);
  const tasks = normalizeSplitTasks(extractTaskSplitJson(output), argv.splitCount);

  if (argv.dryRun) {
    return {
      parentIssue,
      tasks,
      createdIssues: [],
      dryRun: true,
    };
  }

  const createdIssues = [];
  for (let i = 0; i < tasks.length; i++) {
    createdIssues.push(await createChildIssue(parentIssue, tasks[i], i, tasks.length));
  }
  for (const childIssue of createdIssues) {
    await linkChildIssue(parentIssue, childIssue);
  }
  await updateParentIssue(parentIssue, createdIssues);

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
    results.clarification = await runAgentPrompt(prompt, promptText('prompt.system.templates.task.runClarifyOrDecomposeMode.text2'));
  }

  if (argv.decompose) {
    const prompt = promptText('prompt.templates.task.runClarifyOrDecomposeMode.text4', { taskInput: String(taskInput), value2: String(results.clarification ? promptText('prompt.templates.task.runClarifyOrDecomposeMode.text3', { value1: String(results.clarification) }) : '') });
    results.decomposition = await runAgentPrompt(prompt, promptText('prompt.system.templates.task.runClarifyOrDecomposeMode.text5'));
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

  const { isAgentConfigAutoRepairEnabled, runAgentConfigAudit } = await import('./agent-config-audit.lib.mjs');
  await runAgentConfigAudit({ tool: argv.tool, env: process.env, autoRepair: !argv.dryRun && isAgentConfigAutoRepairEnabled({ argv }), requireClean: !argv.dryRun, log, verbose: argv.verbose });

  // Issue #2202 (R6): refresh the agentic CLI before the run drives it, for the
  // same reason /solve does — and, for the same reason, not on a dry run, which
  // drives no CLI at all. Never fatal: a registry outage must not cost the
  // operator their task.
  if (!argv.dryRun && argv.toolUpdate !== false) {
    const { describeFreshnessResult, ensureAgenticCliFreshness } = await import('./agentic-cli-freshness.lib.mjs');
    const freshness = await ensureAgenticCliFreshness({ tools: [argv.tool], verbose: argv.verbose, log: message => log(message, { verbose: true }), ignoreTasks: argv.split ? [taskInput] : [] });
    const freshnessLine = describeFreshnessResult(freshness);
    if (freshnessLine) await log(`🔄 ${freshnessLine}`);
  }

  const { readConfiguredProviderModel } = await import('./tool-provider-projection.lib.mjs');
  const modelOptions = { useRouter: argv.useRouter === true };
  modelOptions.configuredModel = await readConfiguredProviderModel(argv.tool, modelOptions);
  selectedModel = argv.model || (argv.tool === 'codex' ? 'default' : modelOptions.configuredModel || (await resolveRuntimeDefaultModel(argv.tool, { ...modelOptions, log })));
  const validation = await validateRuntimeModelName(selectedModel, argv.tool, modelOptions);
  if (!validation.valid) throw new Error(validation.message);
  if (validation.warning) await log(validation.warning, { level: 'warn' });
  if (['codex', 'antigravity'].includes(argv.tool)) selectedModel = validation.mappedModel;
  await log(formatAligned('🤖', 'Model:', selectedModel));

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

  await log('\n🎉 Task processing completed successfully');
} catch (error) {
  await log(`❌ Error processing task: ${error.message}`, { level: 'error' });
  process.exit(1);
}
