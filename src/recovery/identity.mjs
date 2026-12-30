import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { findStartCommandBinary, getStartCommandVersion } from '../lib/cli/start-command-cli.mjs';
import { solveLockDirectory } from './ownership.mjs';
import { readEvidence, writeEvidence } from './terminal.mjs';

const supported = version => /^(?:[1-9]\d*\.|0\.(?:3[89]|[4-9]\d|\d{3,})\.)/.test(version);
const uuid = value => typeof value === 'string' && taskUuidPattern.test(value);
const directory = (root, id) => join(root, 'identities', id);

function identity(env) {
  const id = env.HIVE_MIND_PARENT_SESSION_ID || env.HIVE_MIND_SOLVE_SESSION;
  if (!uuid(id) || !env.HIVE_MIND_SOLVE_LOCKS) return;
  return { id, path: directory(env.HIVE_MIND_SOLVE_LOCKS, id) };
}

// Claim once across retries, /fix handoffs and Docker restarts. An explicit
// resume keeps its original conversation and never receives --session-id.
export async function claimClaudeId({ resume, env = process.env, log = console.warn } = {}) {
  const task = identity(env);
  if (!task || resume || env.HIVE_MIND_KILL_RECOVERY) return null;
  try {
    await prepareStorageDirectory(task.path);
    await mkdir(join(task.path, 'claimed'), { mode: 0o700 });
    return task.id;
  } catch (error) {
    if (error.code !== 'EEXIST') await log('Claude will assign its own session ID. Task identity reservation failed (' + error.code + ').');
    return null;
  }
}

// Codex allocates the thread itself. Never infer a launcher alias from log
// text. Only record the native ID received in the structured agent stream.
export async function recordAgentId(agent, { env = process.env, log = console.warn } = {}) {
  const task = identity(env);
  if (!task || !uuid(agent) || agent === task.id) return;
  try {
    await writeEvidence(task.path, 'agent.json', { execution: task.id, agent });
  } catch (error) {
    await log('Could not record the agent session alias (' + error.code + '). The execution UUID remains valid.');
  }
}

async function rename(execution, agent) {
  const binary = await findStartCommandBinary();
  if (!binary || !supported(await getStartCommandVersion({ binary }))) return false;
  // The launcher keeps the old name as an alias, refuses collisions under
  // its store lock and leaves the backend/container name unchanged.
  await promisify(execFile)(binary, ['--rename', execution, agent], { timeout: 5000, maxBuffer: 65536 });
  return true;
}

const receipts = new WeakMap();
export async function linkAgentId(info, execution, { homeDir, renameAgent = rename, verbose } = {}) {
  if (!uuid(execution) || info.executionUuid !== execution || ![info.sessionId, info.rootSessionName, ...(info.sessionNameHistory || [])].includes(execution)) return;
  try {
    const item = await readEvidence(join(directory(solveLockDirectory(homeDir), execution), 'agent.json'));
    if (item?.execution !== execution || !uuid(item.agent) || item.agent === execution || receipts.get(info) === item.agent) return;
    if (await renameAgent(execution, item.agent)) receipts.set(info, item.agent);
  } catch (error) {
    if (verbose) console.warn('[session-monitor] Agent alias unavailable (' + error.code + '). Execution retained.');
  }
}
// Before 0.38 an explicit ID could truncate the previous log. A fresh
// container gets a new UUID and links its logs through the launcher store.
// In-place resumes already append to the original execution.
export function trackingArgs({ startVersion, sessionId, previousExecutionUuid }) {
  if (!uuid(sessionId) || !supported(startVersion)) return [];
  const args = ['--session-id', sessionId];
  if (uuid(previousExecutionUuid) && previousExecutionUuid !== sessionId) args.push('--continues', previousExecutionUuid);
  return args;
}
