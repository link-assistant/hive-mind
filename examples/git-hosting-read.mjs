// Read a single issue or review without cloning the repository or posting comments.
import process from 'node:process';
import console from 'node:console';
import { getProviderForUrl } from '../src/lib/git-hosting/index.mjs';

const [link, mode] = process.argv.slice(2);
const anonymous = mode === '--anonymous';
const provider = getProviderForUrl(link, { apiOnly: anonymous || mode === '--api-only', env: anonymous ? {} : process.env });
const target = provider?.parseUrl(link);
if (!target?.valid || !['issue', 'pull'].includes(target.type) || (mode && !['--api-only', '--anonymous'].includes(mode))) {
  console.error('Usage: node examples/git-hosting-read.mjs <issue-or-review-url> [--api-only|--anonymous]');
  process.exitCode = 1;
} else {
  try {
    const { number, state, url } = await provider.getEntity(target);
    console.log(JSON.stringify({ provider: provider.name, number, state, url }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
