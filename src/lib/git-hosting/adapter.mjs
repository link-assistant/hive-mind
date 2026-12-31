// Private subprocess entry point used by routing.mjs. Only the provider
// and repository are forwarded. Authentication stays in the CLI or environment.
import { sanitizeTerminalText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { getProvider } from './index.mjs';
import { dispatch } from './commands.mjs';
import { withTarget } from './context.mjs';
const [name, repo, ...args] = process.argv.slice(2);
try {
  const provider = getProvider(name, { apiOnly: name === 'github', trace: process.env.HIVE_MIND_HOSTING_DEBUG === '1' ? console.error : undefined });
  if (!provider) throw new Error('Unknown git hosting provider');
  const output = await withTarget({ provider: name }, () => dispatch(provider, args, repo === '-' ? undefined : repo));
  if (output) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
} catch (error) {
  console.error(sanitizeTerminalText(String(error?.message || error)));
  process.exitCode = 1;
}
