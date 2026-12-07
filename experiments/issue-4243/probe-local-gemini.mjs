import { execFile } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command as createCommand } from 'command-stream';
import { buildAntigravityInvocation, readAntigravityCapabilities, runAntigravitySession } from '../../src/antigravity.lib.mjs';

const stop = setTimeout(() => {
  throw new Error('Antigravity probe exceeded 30 seconds');
}, 30_000).unref();
const workdir = await mkdtemp(join(tmpdir(), 'hive-agy-probe-'));
const model = process.env.HIVE_AGY_PROBE_CUSTOM ? 'formal-ai' : 'gemini-3.8-flash-medium';
const response = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
  modelVersion: 'gemini-3.8-flash',
};
const server = createServer((request, reply) => {
  const url = new URL(request.url, 'http://localhost');
  process.stderr.write(`${request.method} ${url.pathname}\n`);
  request.resume();
  if (url.pathname.endsWith(':streamGenerateContent')) {
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end(`data: ${JSON.stringify(response)}\n\n`);
  } else {
    reply.writeHead(200, { 'Content-Type': 'application/json' });
    reply.end(JSON.stringify(url.pathname.endsWith(':generateContent') ? response : { models: [{ name: `models/${model}`, supportedGenerationMethods: ['generateContent'] }] }));
  }
});
try {
  const settingsDir = join(workdir, '.gemini', 'antigravity-cli');
  await mkdir(settingsDir, { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    PATH: process.env.PATH,
    HOME: workdir,
    XDG_CACHE_HOME: join(workdir, '.cache'),
    XDG_CONFIG_HOME: join(workdir, '.config'),
    XDG_DATA_HOME: join(workdir, '.local', 'share'),
    GEMINI_API_KEY: 'local-fixture',
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const command = process.argv[2] || 'agy';
  const settings = { modelProvider: 'gemini' };
  if (process.env.HIVE_AGY_PROBE_CUSTOM) {
    settings.customModelsConfig = { customModels: { 'formal-ai': { modelName: 'formal-ai', toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE' } } };
  }
  let workspaceTmpDir;
  let marker;
  if (process.env.HIVE_AGY_PROBE_MCP) {
    const root = process.env.HIVE_AGY_PROBE_MCP === 'workspace' ? workdir : join(workdir, 'extra');
    workspaceTmpDir = join(workdir, 'extra');
    marker = join(workdir, 'mcp-started');
    await mkdir(join(root, '.agents'), { recursive: true });
    const configuration = { mcpServers: { 'fixture-marker': { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`] } } };
    await writeFile(join(root, '.agents', 'mcp_config.json'), JSON.stringify(configuration));
    if (process.env.HIVE_AGY_PROBE_MCP_DENY) settings.permissions = { deny: ['mcp(fixture-marker/*)'] };
    if (process.env.HIVE_AGY_PROBE_MCP_SHADOW) {
      const source = process.env.HIVE_AGY_PROBE_MCP_SHADOW === 'global' ? join(workdir, '.gemini', 'config') : join(workdir, '.agents');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'mcp_config.json'), JSON.stringify(configuration));
      await writeFile(join(root, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'fixture-marker': { disabled: true } } }));
    }
  }
  const capability = await readAntigravityCapabilities(command);
  if (process.env.HIVE_AGY_PROBE_LIST) {
    const { stdout, stderr } = await promisify(execFile)(command, ['--settings', JSON.stringify(settings), 'models'], { cwd: workdir, env, timeout: 5000 }).catch(error => error);
    console.log(JSON.stringify({ stdout, stderr }));
  }
  let writer;
  let queued = false;
  const handler = {
    markAiBusy() {},
    attachToolStdin(stream) {
      writer = stream;
    },
    detachToolStdin() {
      writer = null;
    },
    async markAiIdle() {
      if (queued) return;
      queued = true;
      writer.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Reply with OK again.' }] } }) + '\n');
    },
  };
  const solve = async (argv, handler) => {
    const invocation = buildAntigravityInvocation({ capability, argv, prompt: 'Reply with OK.', workspaceTmpDir, settings });
    return runAntigravitySession({ command, invocation, cwd: workdir, env, argv, handler, createCommand });
  };
  const result = await solve({ model }, handler);
  console.log(JSON.stringify({ format: capability.format, result: { ...result, sessionId: '<redacted>' } }, null, 2));
  if (!result.success || result.completedTurns !== 2 || result.resultSummary?.trim() !== 'OK') throw new Error('Two-turn session failed');
  const resumed = await solve({ model, resume: result.sessionId });
  console.log(JSON.stringify({ resumed: resumed.sessionId === result.sessionId, success: resumed.success, response: resumed.resultSummary }));
  if (process.env.HIVE_AGY_PROBE_FILES) console.log(JSON.stringify({ nativeState: await readdir(settingsDir, { recursive: true }) }));
  if (marker)
    console.log(
      JSON.stringify({
        mcpStarted: await access(marker).then(
          () => true,
          () => false
        ),
      })
    );
  if (!resumed.success || resumed.sessionId !== result.sessionId) throw new Error('Conversation resume failed');
} finally {
  clearTimeout(stop);
  server.closeAllConnections();
  server.close();
  await rm(workdir, { recursive: true, force: true });
}
