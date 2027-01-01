import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUDITABLE_TOOLS, runAgentConfigAudit } from '../lib/agents/config/audit.mjs';
import { probePublishedCodex } from '../lib/agents/cli/agentic-cli-install.mjs';
import { AGENTIC_CLI_TARGETS, readInstalledCliVersion, readLatestPublishedVersion } from '../lib/agents/cli/agentic-cli-updater.mjs';
import { readCodexStockManifest } from '../lib/agents/codex/runtime-probe.mjs';
import { sanitizeCredentialText } from '../lib/logging/sanitize/credential-sanitization-core.mjs';
import { verifyStockCodexCommand } from '../lib/agents/native/native-codex-command.mjs';

const codex = AGENTIC_CLI_TARGETS.find(target => target.id === 'codex');

export async function auditPublishedCodex({ env, log, warn, installed = readInstalledCliVersion, latest = readLatestPublishedVersion, probe = probePublishedCodex, verifyInstalled = verifyStockCodexCommand }) {
  const installedVersion = await installed(codex, { env });
  if (!installedVersion) return undefined;
  const version = await latest(codex);
  if (!version) {
    warn('⚠️ Could not check the latest published @openai/codex version.');
    return undefined;
  }
  try {
    const runtime = version === installedVersion ? await verifyInstalled({ env, searchPath: env.PATH }).catch(() => null) : null;
    const manifest = runtime?.version === version ? await readCodexStockManifest({ ...runtime, searchPath: env.PATH }) : await probe({ version, env });
    const files = manifest?.files;
    if (manifest?.cliVersion !== `codex-cli ${version}` || !files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length || !Object.values(files).every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) throw new Error('Missing or mismatched stock skill manifest.');
    log(`✅ Published @openai/codex ${version} passed the stock runtime probe (installed ${installedVersion}).`);
    return manifest;
  } catch (error) {
    const detail = sanitizeCredentialText(error?.stderr?.toString?.().trim() || error?.message || String(error));
    warn(`⚠️ Published @openai/codex ${version} failed the stock runtime probe (installed ${installedVersion}): ${detail}`);
    return undefined;
  }
}

export async function auditConfig(args = process.argv.slice(2), { env = process.env, log = console.log, warn = console.error, probe = auditPublishedCodex, audit = runAgentConfigAudit } = {}) {
  if (args[0] === 'empty-gemini') {
    const { emptyGemini } = await import('./empty-gemini.mjs');
    log(JSON.stringify(await emptyGemini(args.slice(1), env.HOME)));
    return 0;
  }
  if (args[0] === 'git') {
    const { auditGitConfig } = await import('./maintenance/git-config.mjs');
    return auditGitConfig(args.slice(1), { env, log });
  }
  const usage = 'Usage: hive-manager audit-config [--repair]\n       hive-manager audit-config empty-gemini inspect|save|restore config|antigravity-cli [BACKUP_UUID]\n       hive-manager audit-config git legacy|xdg [--restore PLAN_SHA256]\nAudit global agent settings and quarantine supported additions with --repair.\n';
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    log(usage.trimEnd());
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--repair')) {
    warn(usage.trimEnd());
    return 1;
  }
  const publishedCodexStockManifest = await probe({ env, log, warn });
  const options = { env, requireClean: true, publishedCodexStockManifest };
  let result;
  try {
    result = await audit({ ...options, autoRepair: args[0] === '--repair', log });
  } catch (error) {
    // The global snapshot is the only repair/admission gate. Independent
    // read-only observations can explain a refusal but cannot overturn it.
    for (const tool of AUDITABLE_TOOLS) {
      try {
        const { findings } = await audit({ ...options, tool, autoRepair: false, requireClean: false });
        log(tool + (findings.length ? ' configuration has ' + findings.length + ' findings' : ' configuration clean'));
      } catch (failure) {
        warn(tool + ' configuration blocked. ' + (failure.configDiagnostic || 'Inspect this tool’s settings and managed policy.'));
      }
    }
    warn('Global configuration audit blocked. Check ownership, permissions and link targets. Back up the input and verify a known-good configuration before running hive-manager audit-config again.');
    throw error;
  }
  for (const tool of AUDITABLE_TOOLS) log(tool + ' configuration clean');
  if (result.findings.length === 0) {
    log('✅ Global agent configuration is clean across all audited tools (0 findings).');
  } else if (result.repaired.length > 0 && result.failed.length === 0) {
    log(`✅ Global agent configuration repaired (${result.repaired.length} item${result.repaired.length === 1 ? '' : 's'}).`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await auditConfig();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
