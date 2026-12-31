import { taskOperation, taskKey } from '../../lib/sessions/task-operation.mjs';
import { createBotLogger } from '../../lib/telegram/state/logger.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createLinoApp, accepted, LinoHttpError } from 'lino-rest-api';
import { createItemTarget } from '../../lib/telegram/solve/dependencies.mjs';
import { applyCodexDeploymentDefault } from '../../lib/models/args.mjs';
import { getCommandTool } from '../../lib/telegram/messages/telegram-command-args.mjs';
import { SolveQueue } from '../../lib/telegram/solve/queue.mjs';
import { parseUrl as parseGitHubUrl } from '../../lib/git-hosting/urls.mjs';

import { getAllCachedLimits } from '../../lib/limits/index.mjs';
import { formatTelegramLimitsMessage, parseLimitsOptions } from '../../lib/telegram/commands/telegram-limits-command.mjs';
import { lookupPullRequestIssue } from '../../lib/github/issues/pull-request-issue-url.mjs';
import { queueView } from './telegram.mjs';
import { getLinoYargsFactory } from '../../lib/cli/arguments.mjs';
import { createYargsConfig as solveConfig } from '../../lib/cli/solve/config.mjs';
import { createYargsConfig as hiveConfig } from '../../lib/cli/hive/config.mjs';
import { createYargsConfig as taskConfig } from '../../lib/cli/tasks/config.mjs';
import { partitionFixArgs } from '../../lib/cli/fix/args.mjs';
import { routing } from './options.mjs';
import { clientFor } from './client.mjs';
import { launchOperation, runSolve } from './workers.mjs';

// All local listeners write to the same process log. Opening it once avoids
// rotating another listener's active file during concurrent startup.
let processAudit;

function parseJob(command, body) {
  try {
    const raw = body?.args ?? [];
    if (!Array.isArray(raw) || !raw.every(arg => typeof arg === 'string' && !arg.includes('\0'))) throw new Error('Expected an array of arguments');
    const { args, mode } = routing(raw, null, body?.mode);
    if (args.some(arg => ['--', '--help', '-h', '--version'].includes(arg))) throw new Error('Expected a task');
    for (const value of [body?.tool, body?.issueUrl]) {
      if (value !== undefined && (typeof value !== 'string' || !value || value.startsWith('-') || value.includes('\0'))) throw new Error('Invalid tool or issue URL');
    }
    if (command === 'fix') {
      const parsed = partitionFixArgs(args);
      if (parsed.errors.length || !parsed.repository || !parsed.mode) throw new Error('Expected a repository and fix mode');
      applyCodexDeploymentDefault(args, getCommandTool(args));
      return { args, url: parsed.repository.url, tool: getCommandTool(args), mode };
    }
    if (body?.issueUrl && !args.includes(body.issueUrl)) args.unshift(body.issueUrl);
    if (body?.tool) args.push('--tool', body.tool);
    const config = command === 'solve' ? solveConfig : command === 'task' ? taskConfig : hiveConfig;
    const parser = config(getLinoYargsFactory()(args)).exitProcess(false).showHelpOnFail(false);
    const parsed = parser
      .fail((message, error) => {
        throw error || new Error(message);
      })
      .parseSync();
    const url = command === 'solve' ? parsed['issue-url'] : command === 'task' ? parsed['task-input'] : parsed['github-url'];
    const target = parseGitHubUrl(url);
    if (!target.valid || (command === 'task' && target.type !== 'issue') || (command === 'solve' && !['repo', 'issue', 'pull'].includes(target.type))) throw new Error('Invalid git hosting target');
    applyCodexDeploymentDefault(args, parsed.tool);
    return { args, url, tool: parsed.tool, mode };
  } catch (error) {
    throw new LinoHttpError(400, error.message);
  }
}

function describe(item) {
  const status = { starting: 'running', started: 'completed' }[item.status] || item.status;
  return { id: item.id, operation: taskOperation(item), url: item.url, ...(item.urlContext?.resolvedIssueUrl && { resolvedIssueUrl: item.urlContext.resolvedIssueUrl }), tool: item.tool, createdAt: item.createdAt.toISOString(), startedAt: item.startedAt?.toISOString() ?? null, status, waitingReason: item.waitingReason, exitCode: item.exitCode ?? null };
}

function snapshot(queue, operations) {
  const pending = [...queue.queue, ...queue.dependencies.list()].map(describe);
  const processing = [...queue.processing.values()].map(describe);
  return { queued: pending.length, processingCount: processing.length, pending, processing, completed: queue.completed.map(describe), failed: queue.failed.map(describe), operational: [...operations.values()] };
}

function mergeSnapshots(sources) {
  const merged = {};
  for (const key of ['pending', 'processing', 'completed', 'failed', 'operational']) merged[key] = sources.flatMap(source => source[key]);
  return { ...merged, queued: merged.pending.length, processingCount: merged.processing.length };
}

export async function serve({ hostname = '127.0.0.1', port = 8080, token, upstreams = [], verbose = false, idleSeconds = 0, execute = runSolve, launch = launchOperation, queueOptions = {}, readLimits = getAllCachedLimits } = {}) {
  if (!token && !['127.0.0.1', 'localhost', '::1'].includes(hostname)) throw new Error('Set HIVE_ORCHESTRATOR_TOKEN for a non-loopback listener');
  const app = createLinoApp({ title: 'Hive orchestrator', maxBodyBytes: 256 * 1024 });
  const shutdown = new AbortController();
  const queue = new SolveQueue({ verbose, wakeOnEnqueue: true, executeCallback: item => execute(item, shutdown.signal), ...queueOptions });
  const workers = new Set();
  const operations = new Map();
  const history = new Map();
  const peers = upstreams.map(address => clientFor(address, process.env.HIVE_ORCHESTRATOR_UPSTREAM_TOKEN || token));
  const self = randomUUID();
  let activeRequests = 0;
  let lastBusy = Date.now();
  let serial = Promise.resolve();
  let address;
  const isBusy = () => activeRequests || operations.size || queue.getTotalQueueLength() || queue.dependencies.size || queue.processing.size;

  app.get('/health', () => ({ service: 'orchestrator', status: 'ok' }));
  app.router.use((req, res, next) => {
    if (!token && (req.get('origin') || !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname))) return next(new LinoHttpError(403, 'Local clients only'));
    if (token && req.get('authorization') !== `Bearer ${token}`) return next(new LinoHttpError(401, 'Unauthorized'));
    const chain = req.get('x-hive-chain')?.split(',') ?? [];
    if (chain.includes(self) || chain.length >= 8) return next(new LinoHttpError(508, 'Orchestrator delegation loop'));
    req.forwardHeaders = { 'x-hive-chain': [...chain, self].join(',') };
    activeRequests++;
    res.once('close', () => {
      activeRequests--;
      if (req.method === 'POST') lastBusy = Date.now();
    });
    next();
  });

  async function loads(headers) {
    const results = await Promise.allSettled(peers.map(async peer => ({ peer, state: await peer.probe(headers) })));
    const online = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (peers.length && !online.length) throw new LinoHttpError(503, 'No upstream orchestrator available');
    return online;
  }

  function startOperation(command, job) {
    const id = randomUUID();
    const entry = { id, command, mode: job.mode, url: job.url, status: 'running' };
    const worker = launch({ ...job, command, address, token });
    workers.add(worker);
    operations.set(id, entry);
    let failed = false;
    const finish = (code, signal) => {
      if (!operations.delete(id)) return;
      workers.delete(worker);
      entry.status = !failed && code === 0 && !signal ? 'completed' : 'failed';
      entry.exitCode = code ?? null;
      if (signal) entry.signal = signal;
      history.set(id, entry);
      if (history.size > 100) history.delete(history.keys().next().value);
      audit.event(entry.status === 'failed' ? 'orchestrator_failed' : 'orchestrator_completed', { id, url: job.url });
      console.log(`[orchestrator] ${command} ${id} ${entry.status}`);
    };
    worker.once('error', () => {
      failed = true;
      console.error(`[orchestrator] ${command} ${id}: worker error`);
      // A failed spawn has no pid and need not emit exit. A live process
      // still owns its slot until it actually terminates.
      if (!worker.pid && worker.threadId == null) finish(null);
    });
    worker.once('exit', finish);
    return entry;
  }

  for (const prefix of ['/api/latest', '/api/v0']) {
    const readQueue = async req => {
      const remote = await loads(req.forwardHeaders);
      return mergeSnapshots([snapshot(queue, operations), ...remote.map(({ state }) => state)]);
    };
    app.get(`${prefix}/solve/queue`, readQueue);
    app.get(`${prefix}/solve/limits`, async req => {
      const { tool, detailed } = req.query;
      const filters = parseLimitsOptions(['/limits', ...(tool === undefined ? [] : [tool]), ...(detailed === 'true' ? ['--detailed'] : [])].join(' '));
      if (!filters || (tool !== undefined && (!filters.tool || /\s/.test(tool))) || (detailed !== undefined && !['true', 'false'].includes(detailed))) throw new LinoHttpError(400, 'Invalid limits selection');
      const view = queueView(queue, await readQueue(req), true);
      const readings = await readLimits(verbose, filters);
      return { message: await formatTelegramLimitsMessage(req.query.localTelegram === 'true' ? { ...readings, telegram: null } : readings, view, { locale: req.query.locale, ...filters }) };
    });
    app.get(`${prefix}/solve/task/:id`, async req => {
      const { id } = req.params;
      const item = queue.processing.get(id) || [...queue.queue, ...queue.dependencies.list(), ...queue.completed, ...queue.failed].find(entry => entry.id === id);
      if (item) return describe(item);
      if (operations.has(id) || history.has(id)) return operations.get(id) || history.get(id);
      if (peers.length) {
        try {
          return await Promise.any(peers.map(peer => peer.task(id, req.forwardHeaders)));
        } catch (error) {
          if (error.errors.some(reason => reason.status !== 404)) throw new LinoHttpError(503, 'Upstream task unavailable');
        }
      }
      throw new LinoHttpError(404, 'Unknown task');
    });
    for (const command of ['solve', 'hive', 'fix', 'task']) {
      app.post(`${prefix}/${command}/enqueue`, async req => {
        const job = parseJob(command, req.body);
        if (command === 'hive') return accepted(startOperation(command, job));
        const target = parseGitHubUrl(job.url);
        if (target.type === 'pull') job.urlContext = { ...target, resolvedIssueUrl: await lookupPullRequestIssue(target) };
        // Serialize load measurement and submission so simultaneous calls see
        // earlier admissions. Never replay a POST with an ambiguous outcome.
        const result = serial.then(async () => {
          const online = await loads(req.forwardHeaders);
          const dependency = req.body.dependency;
          const all = [...queue.queue, ...queue.dependencies.list(), ...queue.processing.values(), ...queue.completed, ...queue.failed];
          const targets = [];
          if (dependency) {
            if (!Array.isArray(dependency.ids) || !dependency.ids.length || !['finish', 'success'].includes(dependency.mode)) throw new LinoHttpError(400, 'Invalid dependencies');
            if (online.length) {
              const owner = online.find(({ state }) => dependency.ids.every(id => [...state.pending, ...state.processing, ...state.completed, ...state.failed].some(item => item.id === id)));
              if (!owner) throw new LinoHttpError(409, 'Dependencies must belong to one available execution queue');
              return owner.peer.enqueue(command, { args: job.args, dependency }, req.forwardHeaders);
            }
            for (const id of dependency.ids) {
              const target = all.find(entry => entry.id === id);
              if (!target) throw new LinoHttpError(409, 'Dependency unavailable on this orchestrator');
              targets.push(createItemTarget(target));
            }
          }
          const operation = taskOperation({ command, args: job.args });
          const local = queue.findLaunchConflict(job.url, targets, operation);
          const duplicate = online.some(({ state }) => [...state.pending, ...state.processing].some(item => taskKey(item.url, taskOperation(item)) === taskKey(job.url, operation)));
          if (local || duplicate) throw new LinoHttpError(409, `Task already queued or running (${operation})`);
          if (online.length) {
            const load = ({ state }) => state.queued + state.processingCount;
            const selected = online.sort((a, b) => load(a) - load(b))[0];
            if (verbose) console.log(`[orchestrator] Delegating to peer ${peers.indexOf(selected.peer)} with load ${load(selected)}`);
            return selected.peer.enqueue(command, { args: job.args }, req.forwardHeaders);
          }
          const options = { ...job, command, id: randomUUID(), infoBlock: job.url };
          const item = dependency ? queue.enqueueAfter(options, { targets, mode: dependency.mode }) : queue.enqueue(options);
          if (dependency) await queue.reconcileDependencies();
          audit.event('orchestrator_queued', { id: item.id, url: item.url });
          console.log(`[orchestrator] Queued ${item.id} (${item.tool})`);
          return describe(item);
        });
        serial = result.catch(() => {});
        return accepted(await result);
      });
    }
  }

  const server = app.app.listen(port, hostname);
  await once(server, 'listening');
  const host = hostname === '0.0.0.0' ? '127.0.0.1' : hostname === '::' ? '::1' : hostname;
  address = `${host.includes(':') ? `[${host}]` : host}:${server.address().port}`;
  const audit = (processAudit ??= createBotLogger({ baseName: 'orchestrator', mirrorConsole: false }));
  audit.event('orchestrator_started', { pid: process.pid });
  function close() {
    if (shutdown.signal.aborted) return;
    audit.event('orchestrator_stopped', { pid: process.pid });
    clearInterval(timer);
    queue.stop();
    shutdown.abort();
    for (const worker of workers) {
      if (worker.terminate) Promise.resolve(worker.terminate()).catch(() => console.error('[orchestrator] Worker termination unconfirmed'));
      else worker.kill?.();
    }
    server.close();
  }
  const timer =
    idleSeconds &&
    setInterval(() => {
      if (isBusy()) lastBusy = Date.now();
      else if (Date.now() - lastBusy >= idleSeconds * 1000) close();
    }, 1000);
  return { address, queue, server, close };
}
