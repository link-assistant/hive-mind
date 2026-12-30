#!/usr/bin/env node
/** Run, verify and clean one Hello World matrix row; artifacts survive cleanup. */
import { retryFreshClone, preservePartialClone } from '../../../git/fresh-clone.mjs';
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { buildDockerArgv } from '../formal-ai-draft.mjs';
import { buildE2eSolveArgv, evaluateE2eRun, formatE2eReport, parseIssue, parseIssueUrl, matrixPullRequest, verifyMatrixHead } from '../e2e-hello-world.mjs';
import { helloWorldReadme, helloWorldIssue } from '../fixtures/hello-world-task.mjs';
import { disposableTarget, createBranchFixture, cleanupBranchFixture, fixtureBranch } from '../fixtures/task-fixture.mjs';
import { verifyGeneratedWorkflow } from '../fixtures/e2e-workflow.mjs';
import { detectWorkflowPushRejection, splitE2eVerdict, stagedWorkflowExecution, stagedWorkflowTarget, workflowDirectoryForLayer, workflowPushRejectionResult } from '../fixtures/e2e-matrix-harness.mjs';
import { gh, ghApi, ghList } from '../actions.mjs';
import { collectGeneratedEvidence } from '../fixtures/e2e-generated-evidence.mjs';
import { AGENT_PROVIDER_MODEL_OVERLAYS } from '../../../agents/model-overlay.mjs';
import { agentModels } from '../../../../models/catalog.mjs';

const env = process.env;
env.FORMAL_AI_INSTALL_GRANT ||= 'workspace';
const args = process.argv.slice(2);
const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const tool = option('--tool');
const model = option('--model');
const isolation = option('--isolation') || 'branch';
const keep = args.includes('--keep') || env.E2E_KEEP === 'true';
const dryRun = args.includes('--dry-run');
const image = env.E2E_IMAGE || 'hive-e2e:candidate';
if (!['claude', 'agent', 'codex'].includes(tool) || !model || !['branch', 'repository'].includes(isolation)) throw new Error('usage: --tool <claude|agent|codex> --model <model> [--isolation branch|repository] [--keep] [--dry-run]');
if (isolation === 'repository' && env.AUTOMATION_CAN_CREATE_REPOSITORIES !== 'true' && !dryRun) throw new Error('Repository isolation requires verified can-create-repositories; branch isolation works in every layer');
const hostLogDir = env.E2E_LOG_DIR || join(env.RUNNER_TEMP || tmpdir(), 'e2e-hello-world-logs');
mkdirSync(hostLogDir, { recursive: true });
chmodSync(hostLogDir, 0o777);
const evidence = { tool, model, isolation, layer: env.AUTOMATION_LAYER || 'default', formalAiTag: env.E2E_FORMAL_AI_TAG || null, startedAt: new Date().toISOString(), resources: null, passed: false };
const save = () => writeFileSync(join(hostLogDir, 'result.json'), JSON.stringify(evidence, null, 2));
// Issue #3332: harness failures (rejected workflow push, wrong image, missing
// credential) are reported apart from the model's assertions.
const harness = [];
// The default token cannot push .github/workflows, so a task this run creates asks for ci/.
const workflowDir = !option('--issue') && isolation === 'branch' ? workflowDirectoryForLayer(evidence.layer) : '.github/workflows/';
evidence.workflowDir = workflowDir;
let issueUrl = option('--issue');
const run = (command, argv, logName) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, argv, { env: { ...env, GITHUB_TOKEN: env.GH_TOKEN || env.GITHUB_TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', chunk => {
        appendFileSync(join(hostLogDir, logName), chunk);
        process.stdout.write(chunk);
        // Only act/create-repo output is consumed in memory; session logs stay on disk.
        if (logName !== 'solve.log') stdout = (stdout + chunk).slice(-32 * 1024 * 1024);
      });
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, stdout }));
  });
let resource;
let pullRequest;
let workspace;
try {
  let baseBranch;
  if (!issueUrl) {
    const runId = `${env.GITHUB_RUN_ID || randomUUID()}${env.GITHUB_RUN_ATTEMPT && env.GITHUB_RUN_ATTEMPT !== '1' ? `-${env.GITHUB_RUN_ATTEMPT}` : ''}`;
    baseBranch = fixtureBranch({ runId, tool, model });
    if (dryRun) issueUrl = `https://github.com/${env.GITHUB_REPOSITORY || 'owner/repo'}/issues/1`;
    else if (isolation === 'branch') {
      const repository = disposableTarget(env);
      const language = env.E2E_LANGUAGE || { claude: 'Kotlin', agent: 'Scala', codex: 'Rust' }[tool];
      resource = await createBranchFixture({
        repository,
        baseBranch,
        readme: helloWorldReadme({ repoName: repository.split('/')[1], randomLanguage: language }),
        ...helloWorldIssue(language, { workflowDir }),
        onResource: partial => {
          resource = partial;
          evidence.resources = partial;
          save();
        },
      });
      issueUrl = resource.issueUrl;
    } else {
      if (env.ENABLE_REAL_GITHUB_E2E !== 'true') throw new Error('Repository creation needs explicit live opt-in');
      baseBranch = undefined;
      const created = await run('node', ['create-test-repo.mjs'], 'create-repo.log');
      issueUrl = parseIssueUrl(created.stdout);
      if (created.code !== 0 || !issueUrl) throw new Error('create-test-repo.mjs did not produce a task issue');
      const parsed = parseIssue(issueUrl);
      resource = { repository: parsed.repository, issueNumber: parsed.number, issueUrl, branches: [], tips: {} };
    }
  }
  const { repository, number: issueNumber } = parseIssue(issueUrl);
  evidence.issueUrl = issueUrl;
  evidence.resources = resource || null;
  const usesFreeKilo = tool === 'agent' && Object.hasOwn(AGENT_PROVIDER_MODEL_OVERLAYS, agentModels[model]);
  const modelKeys = model === 'formal-ai' || usesFreeKilo ? [] : tool === 'claude' ? ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] : ['OPENAI_API_KEY'];
  const dockerArgv = buildDockerArgv({ solveArgv: buildE2eSolveArgv({ issueUrl, tool, model, baseBranch, logDir: '/home/box/logs' }), solveCommand: '/opt/hive-e2e/src/cli/solve.mjs', image, hostLogDir, forwardEnv: ['GH_TOKEN', ...modelKeys, 'FORMAL_AI_INSTALL_GRANT', 'GITHUB_ACTIONS'] });
  console.log(`$ docker ${dockerArgv.join(' ')}`);
  if (dryRun) process.exit(0);
  const version = await run('docker', ['run', '--rm', '--entrypoint', 'formal-ai', image, '--version'], 'image-version.log');
  evidence.formalAiVersion = version.stdout.trim();
  const installed = /^(?:formal-ai )?(\d+\.\d+\.\d+)$/.exec(evidence.formalAiVersion)?.[1];
  if (version.code !== 0 || !installed || (evidence.formalAiTag && installed !== evidence.formalAiTag.replace(/^v/, ''))) throw new Error(`Task image does not contain the shipped Formal AI ${evidence.formalAiTag} (found ${evidence.formalAiVersion || 'none'})`);
  harness.push({ name: 'task image runs the shipped Formal AI', ok: true, reason: evidence.formalAiVersion || 'unknown' });
  const session = await run('docker', dockerArgv, 'solve.log');
  evidence.solveExitCode = session.code;
  const solveLogPath = join(hostLogDir, 'solve.log');
  const solveLog = existsSync(solveLogPath) ? readFileSync(solveLogPath, 'utf8') : '';
  pullRequest = matrixPullRequest(await ghList(`repos/${repository}/pulls?state=all&per_page=100`), repository, issueNumber, baseBranch);
  let files = [];
  let generatedEvidence = null;
  let execution = { mode: 'none', checks: [], workflowLog: '' };
  const comments = [];
  if (pullRequest) {
    evidence.pullRequestUrl = pullRequest.url;
    evidence.headSha = pullRequest.headRefOid;
    if (resource) {
      resource.pullRequestNumber = pullRequest.number;
      resource.branches.push(pullRequest.headRefName);
      resource.tips[pullRequest.headRefName] = pullRequest.headRefOid;
    }
    const changes = await ghList(`repos/${repository}/pulls/${pullRequest.number}/files?per_page=100`);
    files = changes.map(file => file.filename);
    generatedEvidence = await collectGeneratedEvidence({ changes, issueNumber, pullRequest, tool, model, version: installed, readBlob: sha => ghApi(`repos/${repository}/git/blobs/${sha}`), readTree: sha => ghApi(`repos/${repository}/git/trees/${sha}?recursive=1`) });
    const workflows = files.filter(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
    const staged = workflowDir === '.github/workflows/' ? [] : files.filter(file => file.startsWith(workflowDir) && /^[^/]+\.ya?ml$/.test(file.slice(workflowDir.length)));
    // act runs each workflow from a clone of the head branch; a staged workflow is copied into place first.
    const runAct = async entries => {
      workspace = await mkdtemp(join(tmpdir(), 'hive-e2e-act-'));
      await retryFreshClone(workspace, () => gh(['repo', 'clone', repository, workspace, '--', '--branch', pullRequest.headRefName, '--single-branch', '--depth', '1'], { transientMaxAttempts: 1, beforeRateLimitRetry: () => preservePartialClone(workspace) }));
      const event = { action: 'synchronize', number: pullRequest.number, pull_request: await ghApi(`repos/${repository}/pulls/${pullRequest.number}`), repository: await ghApi(`repos/${repository}`) };
      const checkout = await promisify(execFile)('git', ['-C', workspace, 'rev-parse', 'HEAD'], { timeout: 10_000 });
      verifyMatrixHead(pullRequest, event.pull_request, checkout.stdout.trim());
      const eventPath = join(hostLogDir, 'pull-request-event.json');
      writeFileSync(eventPath, JSON.stringify(event));
      const results = [];
      for (const { source, target } of entries) {
        if (source !== target) {
          mkdirSync(dirname(join(workspace, target)), { recursive: true });
          copyFileSync(join(workspace, source), join(workspace, target));
        }
        results.push(await run('act', ['pull_request', '-W', join(workspace, target), '--directory', workspace, '--container-architecture', 'linux/amd64', '--eventpath', eventPath, '--json', '-s', 'GITHUB_TOKEN', '-P', 'ubuntu-latest=catthehacker/ubuntu:act-24.04', '-P', 'ubuntu-24.04=catthehacker/ubuntu:act-24.04'], 'act.log'));
      }
      return { code: results.some(result => result.code !== 0) ? 1 : 0, stdout: results.map(result => result.stdout).join('\n') };
    };
    if (workflows.length)
      execution = await verifyGeneratedWorkflow({
        repository,
        pullRequest,
        workflows,
        layer: evidence.layer,
        timeoutMs: Number(env.E2E_CHECKS_TIMEOUT_MINUTES || 30) * 60_000,
        runAct: () => runAct(workflows.map(workflow => ({ source: workflow, target: workflow }))),
      });
    else if (staged.length) execution = stagedWorkflowExecution(await runAct(staged.map(source => ({ source, target: stagedWorkflowTarget(source) }))), staged);
    for (const number of [pullRequest.number, issueNumber]) comments.push(...(await ghList(`repos/${repository}/issues/${number}/comments?per_page=100`)).map(comment => comment.body));
    const current = await ghApi(`repos/${repository}/pulls/${pullRequest.number}`);
    verifyMatrixHead(pullRequest, current);
    if (!Number.isSafeInteger(current.changed_files) || current.changed_files !== new Set(files).size || current.changed_files !== files.length) throw new Error('Incomplete matrix file inventory');
  }
  // A workflow a later push did deliver is not missing (#3332).
  const rejection = detectWorkflowPushRejection(solveLog, { files: pullRequest ? files : null });
  harness.push(rejection ? workflowPushRejectionResult(rejection, { layer: evidence.layer }) : { name: 'workflow push accepted', ok: true, reason: 'no unrecovered workflow push rejection in solve.log' });
  const evaluation = evaluateE2eRun({ pullRequest, files, checks: execution.checks, workflowLog: execution.workflowLog, comments, workflowDir, generatedEvidence });
  if (baseBranch && pullRequest?.baseRefName !== baseBranch) evaluation.results.push({ name: 'isolated base branch', ok: false, reason: `Expected ${baseBranch}, received ${pullRequest?.baseRefName}` });
  if (session.code !== 0) evaluation.results.push({ name: 'solve completed', ok: false, reason: `solve exited ${session.code}` });
  evaluation.passed = evaluation.results.every(result => result.ok);
  const verdict = splitE2eVerdict({ harness, evaluation });
  Object.assign(evidence, { evaluation, harness, verdict: { harness: verdict.harness.ok, model: verdict.model.judged ? verdict.model.ok : null }, passed: verdict.passed, execution: { ...execution, workflowLog: undefined }, files });
  writeFileSync(join(hostLogDir, 'workflow.log'), execution.workflowLog);
  const report = formatE2eReport({ tool, model, issueUrl, pullRequestUrl: pullRequest?.url, evaluation, harness });
  const strategy = `Workflow execution: **${execution.mode}**${execution.fallbackReason ? ` (${execution.fallbackReason})` : ''}.\n`;
  console.log(report + strategy);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report + strategy);
} catch (error) {
  evidence.error = error.message;
  console.error(error.message);
  // A run that stopped before judging the model is a harness failure; say so in the summary.
  harness.push({ name: 'harness run', ok: false, reason: `harness: ${error.message}` });
  Object.assign(evidence, { harness, verdict: { harness: false, model: null }, passed: false });
  const report = formatE2eReport({ tool, model, issueUrl: issueUrl ?? 'none', pullRequestUrl: pullRequest?.url, evaluation: { passed: false, results: [] }, harness });
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report);
} finally {
  // An error during evidence collection still closes the PR solve opened.
  if (resource && !keep) {
    if (!resource.pullRequestNumber && resource.issueNumber) {
      try {
        const found = matrixPullRequest(await ghList(`repos/${resource.repository}/pulls?state=open&per_page=100`), resource.repository, resource.issueNumber, resource.baseBranch);
        if (found) {
          resource.pullRequestNumber = found.number;
          resource.branches.push(found.headRefName);
          resource.tips[found.headRefName] = found.headRefOid;
        }
      } catch (error) {
        evidence.cleanupDiscoveryError = error.message;
        evidence.passed = false;
      }
    }
    const cleanup = await cleanupBranchFixture(resource);
    evidence.cleanupErrors = cleanup.errors;
    evidence.cleanupRetainedBranches = cleanup.retainedBranches;
    // R5 requires physical branch deletion for a fully passing matrix row.
    if (cleanup.errors.length || cleanup.retainedBranches.length) evidence.passed = false;
  }
  if (workspace) await rm(workspace, { recursive: true, force: true });
  evidence.finishedAt = new Date().toISOString();
  save();
}
process.exitCode = evidence.passed ? 0 : 1;
