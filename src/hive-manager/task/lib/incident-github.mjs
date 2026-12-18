import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { retryGitHubOperation } from '../../../github-operation-retry.lib.mjs';
import { isRateLimitError } from '../../../github-rate-limit.lib.mjs';

const run = promisify(execFile);

// A gh error message includes the entire command, potentially including the
// reviewed body. Only expose the operation and a safe failure classification.
export async function incidentGitHub(args, { read = false, timeout = 30_000 } = {}) {
  const operation = read ? 'API read' : args.slice(0, 2).join(' ');
  let attempts = 0;
  try {
    return await retryGitHubOperation(
      async () => {
        attempts++;
        const { stdout } = await run('gh', args, { timeout, killSignal: 'SIGKILL', maxBuffer: read ? 2 * 1024 * 1024 : 4096, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }).catch(error => {
          if (error.killed) throw new Error(`request timed out after ${timeout}ms`);
          throw error;
        });
        return read ? JSON.parse(stdout) : stdout.trim();
      },
      {
        label: `GitHub incident ${operation}`,
        // A lost response can mask a successful mutation. Retry the marker
        // lookup on resume, never blindly repeat a create or comment.
        maxAttempts: 3,
        beforeRetry: ({ failure }) => {
          // Only a failed connection setup proves no HTTP request was sent.
          // Inspect stderr alone: the command line contains arbitrary body text.
          if (!read && !/^(?:[^\n]*: )?(?:dial tcp |net\/http: TLS handshake timeout)/i.test(failure.stderr?.trim() ?? '')) throw failure;
        },
        sharedBudget: true,
        retryTruncatedReply: read,
        isFailedResult: () => false,
        delayMs: 1000,
        backoff: 2,
        rateLimit: { isRateLimited: error => read && isRateLimitError(error), wait: (_, attempt) => sleep(1000 * 2 ** (attempt - 1)) },
        log: message => {
          if (process.env.HIVE_MIND_VERBOSE === '1') console.warn(message);
        },
      }
    );
  } catch (error) {
    const reason = error.message.startsWith('request timed out') ? error.message : isRateLimitError(error) ? 'rate limited' : (error.stderr?.match(/HTTP \d{3}/)?.[0] ?? 'check connectivity and gh authentication');
    throw new Error(`GitHub ${operation} failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: ${reason}.`, { cause: error });
  }
}
