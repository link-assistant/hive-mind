import { performance } from 'node:perf_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readBoundedFile } from '../lib/files.mjs';
import { privateReport } from '../host-report.mjs';

export async function evaluateTrials(plans, { compare, trial, probe, rollback }) {
  const results = [];
  let best = null;
  for (const plan of plans) {
    await compare();
    const id = randomBytes(16).toString('hex');
    let passed;

    let ms;
    try {
      await trial(plan, id);
      const start = performance.now();
      passed = (await probe()) === true;
      ms = Math.round(performance.now() - start);
    } finally {
      await rollback(id);
      await compare();
    }
    const result = { candidate: plan.candidate, passed, ms };
    results.push(result);
    if (passed && (!best || best.ms > result.ms)) best = result;
  }
  return { results, best: best?.candidate ?? null };
}

function manager(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('bash', [fileURLToPath(new URL('../cli.sh', import.meta.url)), ...args], { encoding: 'utf8', maxBuffer: 65536, timeout: args[0] === 'proxy-test' ? 180000 : 30000, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) reject(new Error('Manager operation failed'));
      else resolve(stdout);
    });
    child.stdin.on('error', () => reject(new Error('Manager input failed')));
    child.stdin.end(input);
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { apply: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return console.log('proxy-matrix CONFIG.json [--apply sha256:HEX] (review staged trials on this network)');
  if (positionals.length !== 1) throw new Error();
  const raw = await readBoundedFile(positionals[0], 65536, 'matrix');
  const config = JSON.parse(raw);
  const { host, profile, port = 443, publicHost, network, knownGood, secretFile, sessionFile, credentials, candidates, reportDir, proxyName } = config;
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 12 || new Set(candidates).size !== candidates.length || ![network, ...candidates].every(name => typeof name === 'string' && /^[\w][\w.-]{0,80}$/.test(name))) throw new Error();
  if (![publicHost, knownGood, secretFile, sessionFile, credentials, reportDir, ...[host, profile, proxyName].filter(item => item !== undefined)].every(value => typeof value === 'string' && value && !value.startsWith('-')) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  if (config.appConfig !== undefined) {
    const app = JSON.parse(await readBoundedFile(config.appConfig, 1048576, 'application settings'));
    const route = app.proxy ?? app;
    const secret = (await readBoundedFile(secretFile, 1024, 'secret')).toString().trim().toLowerCase();
    const expected = secret.length === 32 ? 'dd' + secret : secret;
    if (route.host !== publicHost || Number(route.port) !== port || Buffer.from(route.secret, 'base64').toString('hex') !== expected) throw new Error();
  }
  const snapshot = await readBoundedFile(knownGood, 65536, 'snapshot');
  if (!/^running=true$/m.test(snapshot.toString())) throw new Error();
  const proxy = [...(host ? ['--host', host] : []), 'deploy', ...(profile ? ['--profile', profile] : []), 'proxy', '--port', String(port), ...(proxyName ? ['--proxy-name', proxyName] : [])];
  const compare = () => manager([...proxy, 'compare', '-'], snapshot);
  await compare();
  const plans = [];
  for (const candidate of candidates) plans.push({ candidate, plan: await manager([...proxy, '--candidate', candidate, 'trial-plan']) });
  const approval = 'sha256:' + createHash('sha256').update(raw).update(snapshot).update(JSON.stringify(plans)).digest('hex');
  if (values.apply === undefined) return console.log(JSON.stringify({ network, plans, approval }));
  if (values.apply !== approval) throw new Error();
  const probe = async () => {
    try {
      const result = JSON.parse(await manager(['proxy-test', '--proxy-host', publicHost, '--proxy-port', String(port), '--session-file', sessionFile, '--credentials', credentials, '--secret-file', secretFile, '--media', '--roundtrip-photo']));
      if (result.warning) console.error('Proxy probe completed with a warning. Check Saved Messages and the cleanup receipt.');
      return result.route === 'proxy' && result.text === true && result.document === 32768 && Number.isSafeInteger(result.photo) && result.photo > 0 && result.photo <= 2 * 1024 * 1024 && result.cleaned === true;
    } catch {
      return false;
    }
  };
  if (!(await probe())) throw new Error();
  const report = await evaluateTrials(plans, { compare, probe, trial: ({ candidate, plan }, id) => manager([...proxy, '--candidate', candidate, '--trial-id', id, 'trial', '-'], plan), rollback: id => manager([...proxy, '--trial-id', id, 'rollback']) });
  privateReport(reportDir, 'matrix', { network, approval, ...report });
  console.log(JSON.stringify(report));
  if (!report.best) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error('Matrix aborted. Verify configuration, approval and known-good snapshot. Inspect any outstanding rollout before retrying proxy rollback.');
    process.exitCode = 1;
  });
