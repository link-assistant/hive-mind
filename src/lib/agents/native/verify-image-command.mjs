/** Image launchers, including version probes, must admit the selected package before execution. */
import { isStockCodexAllowed, verifyStockCodexCommand } from './native-codex-command.mjs';
import { verifyNativeGeminiCommand } from './native-gemini-command.mjs';

const [, , tool, command] = process.argv;
try {
  if (tool === 'gemini') await verifyNativeGeminiCommand({ command });
  else if (tool !== 'codex' || !isStockCodexAllowed(process.env) || !(await verifyStockCodexCommand({ command }))) throw new Error('Unsupported command.');
} catch {
  const pkg = tool === 'gemini' ? '@google/gemini-cli' : '@openai/codex';
  console.error(`Unverified image command. Reinstall upstream ${pkg} and migrate split storage before running it.`);
  process.exitCode = 1;
}
