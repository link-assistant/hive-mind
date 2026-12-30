// Opt-in Linux test of the installed scheduler. Provide a native executable,
// using the opt-in environment variable. No credentials or model required.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { stopRuntimeProbe } from '../src/lib/agents/runtime-probe.mjs';
import { parse, stringify } from 'smol-toml';

const key = 'max_concurrent_threads_per_session';
export async function runAdmissionProbe(root, args, binary = process.env.HIVE_MIND_CODEX_BINARY) {
  const cpu = (await readFile('/proc/self/status', 'utf8')).match(/^Cpus_allowed_list:\s*(\d+)/m)[1];
  const child = spawn('taskset', ['-c', cpu, 'prlimit', '--core=0', '--as=1073741824', '--stack=4194304', '--', binary, 'exec', '--json', '--skip-git-repo-check', ...args], {
    // A protocol change can leave the scheduler waiting for a stub.
    timeout: 30000,
    killSignal: 'SIGKILL',
    cwd: root,
    detached: true,
    env: { GIT_ALLOW_PROTOCOL: 'file', HOME: root, CODEX_HOME: root, PATH: process.env.PATH, TOKIO_WORKER_THREADS: '1', RAYON_NUM_THREADS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let diagnostics = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  child.stderr.on('data', chunk => {
    diagnostics += chunk;
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  let result;
  try {
    // A plugin helper can retain the pipes or keep writing after leader exit.
    result = await once(child, 'exit');
  } finally {
    await stopRuntimeProbe(child, closed, true);
  }
  const [code, signal] = result;
  assert.equal(code, 0, signal || diagnostics.slice(-800));
  const events = output
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.ok(events.some(event => event.type === 'turn.completed'));
  return events.find(event => event.type === 'thread.started')?.thread_id;
}

// The loopback Responses fixture only emits empty thread requests and a
// terminal message. Inspect the scheduler's actual replies on the next turn.
// Hold child responses until the admission decision. Returning immediately
// releases capacity and can admit a fourth worker under a three-child cap.
export async function verifyAdmission(home, { admitted, reject = false, resume = false }) {
  const attempts = admitted + Number(reject);
  assert.ok(Number.isSafeInteger(admitted) && admitted > 0 && attempts <= 5);
  const source = parse(await readFile(join(home, 'config.toml'), 'utf8'));
  const lower = source.features?.multi_agent_v2?.[key];
  const root = await mkdtemp(join(tmpdir(), 'admission-'));
  const route = '/' + randomUUID();
  const receipts = new Map();
  let requests = 0;
  let sent = 0;
  let seed = resume;
  const release = Promise.withResolvers();
  const serve = async (req, res) => {
    if (req.url !== route + '/responses' || req.method !== 'POST' || ++requests > 16) return res.writeHead(400).end();
    const n = requests;
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2 ** 20) return res.writeHead(413).end();
    }
    const body = JSON.parse(raw);
    const primary = body.tools.some(tool => tool.name === 'collaboration');
    if (primary) {
      for (const input of body.input) if (input.type === 'function_call_output') receipts.set(input.call_id, input.output);
    }
    if (!primary && !sent) return res.writeHead(400).end();
    if (!primary) await release.promise;
    if (receipts.size === attempts) release.resolve();
    if (primary && !seed && !receipts.size && sent) return res.writeHead(409).end();
    const invoke = primary && !seed && sent < attempts;
    const item = invoke ? { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', call_id: 'mock' + ++sent, id: 'call' + n, arguments: JSON.stringify({ task_name: 'stub' + sent, message: 'empty fixture', fork_turns: 'none' }) } : { type: 'message', id: 'm' + n, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
    const id = 'r' + n;
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    emit('response.created', { response: { id } });
    emit('response.output_item.done', { item });
    emit('response.completed', { response: { id, status: 'completed', output: [item] } });
    res.end();
  };
  const server = createServer((req, res) => serve(req, res).catch(() => res.destroy()));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Only project the two numbers under test. Never reuse a provider,
    // credential, role, hook or plugin from the worker or the operator.
    const config = {
      model: 'gpt-5.4',
      model_provider: 'fixture',
      check_for_update_on_startup: false,
      sandbox_mode: 'read-only',
      model_providers: { fixture: { name: 'fixture', base_url: 'http://127.0.0.1:' + server.address().port + route, wire_api: 'responses', request_max_retries: 0, stream_max_retries: 0 } },
      agents: { [key]: source.agents[key] },
      features: { apps: false, plugins: false, remote_plugin: false, multi_agent_v2: lower == null ? true : { enabled: true, [key]: lower } },
    };
    await writeFile(join(root, 'config.toml'), stringify(config));
    if (resume) {
      const id = await runAdmissionProbe(root, ['seed']);
      assert.ok(id);
      seed = false;
      assert.equal(await runAdmissionProbe(root, ['resume', id, 'primary']), id);
    } else await runAdmissionProbe(root, ['primary']);
    assert.equal(receipts.size, attempts);
    for (let i = 1; i <= admitted; i++) assert.equal(JSON.parse(receipts.get('mock' + i)).task_name, '/root/stub' + i);
    if (reject) assert.match(receipts.get('mock' + attempts), /agent thread limit reached/);
  } finally {
    release.resolve();
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
}
