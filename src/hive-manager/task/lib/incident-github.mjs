import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { retryGitHubOperation } from '../../../github-operation-retry.lib.mjs';
import { isRateLimitError, parseRateLimitReset } from '../../../github-rate-limit.lib.mjs';

const run = promisify(execFile);
const deadline = new AsyncLocalStorage();

// All nested lookups, retries and writes made by one publisher share a
// monotonic budget. Never race an unfinished mutation against lock release.
export function withIncidentDeadline(operation, budgetMs = 60_000) {
  return deadline.run(performance.now() + budgetMs, operation);
}

function remaining() {
  return Math.floor((deadline.getStore() ?? Infinity) - performance.now());
}

async function backoff(ms) {
  if (ms >= remaining()) throw new Error('Incident deadline reached. Retry the approved command later.');
  await sleep(ms);
}

// A gh error message includes the entire command, potentially including the
// reviewed body. Only expose the operation and a safe failure classification.
export async function incidentGitHub(args, { read = false, timeout = 30_000 } = {}) {
  const operation = read ? 'API read' : args.slice(0, 2).join(' ');
  let attempts = 0;
  try {
    return await retryGitHubOperation(
      async () => {
        const limit = Math.min(timeout, remaining());
        if (limit <= 0) throw new Error('Incident deadline reached. Retry the approved command later.');
        attempts++;
        const { stdout } = await run('gh', args, { timeout: limit, killSignal: 'SIGKILL', maxBuffer: read ? 2 * 1024 * 1024 : 4096, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }).catch(error => {
          if (error.killed) throw new Error(`request timed out after ${limit}ms`);
          throw error;
        });
        return read ? JSON.parse(stdout) : stdout.trim();
      },
      {
        label: `GitHub incident ${operation}`,
        // A lost response can mask a successful mutation. Retry the marker
        // lookup on resume, never blindly repeat a create or comment.
        maxAttempts: 3,
        networkMaxAttempts: Infinity, // backoff still enforces the shared publication deadline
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
        sleep: backoff,
        rateLimit: {
          isRateLimited: error => read && isRateLimitError(error),
          wait: async (failure, attempt) => {
            const delay = 1000 * 2 ** (attempt - 1);
            const reset = parseRateLimitReset(failure);
            if (reset && reset.getTime() - Date.now() > delay) throw failure;
            await backoff(delay);
          },
        },
        log: message => {
          if (process.env.HIVE_MIND_VERBOSE === '1') console.warn(message);
        },
      }
    );
  } catch (error) {
    if (error.message.startsWith('Incident deadline')) throw error;
    const reason = error.message.startsWith('request timed out') ? error.message : isRateLimitError(error) ? 'rate limited, retry after the GitHub rate limit resets' : (error.stderr?.match(/HTTP \d{3}/)?.[0] ?? 'check connectivity and gh authentication');
    throw new Error(`GitHub ${operation} failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: ${reason}.`, { cause: error });
  }
}
