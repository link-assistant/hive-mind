// Run in a short-lived child. Neither the in-place supervisor nor Telegram's
// polling thread should ever perform synchronous config reads or repairs.
import { pathToFileURL } from 'node:url';

try {
  const boot = process.argv[2] === '--before-boot';
  const preflight = boot || process.argv[2] === '--preflight';
  const { isAgentConfigAutoRepairEnabled, runAgentConfigAudit } = await import(preflight ? pathToFileURL(process.argv[3]).href : './audit.mjs');
  await runAgentConfigAudit({
    env: process.env,
    autoRepair: (!preflight || boot) && isAgentConfigAutoRepairEnabled(),
    requireClean: true,
    log: async message => {
      if (!preflight) console.log(message);
    },
    verbose: process.argv.includes('--verbose'),
  });
} catch (error) {
  const detail = typeof error?.configDiagnostic === 'string' ? error.configDiagnostic : 'Agent configuration failed admission. Run hive-manager audit-config before retrying.';
  console.error('Configuration preflight failed. ' + detail);
  process.exitCode = 1;
}
