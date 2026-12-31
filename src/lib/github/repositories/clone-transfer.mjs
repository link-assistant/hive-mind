import { routeClone } from '../../git-hosting/routing.mjs';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { assertEmptyCloneTarget } from '../../git/fresh-clone.mjs';

// The transfer counter includes rate-limit retries. Never start a second
// transfer over the previous destination, including after cancellation.
export function cloneTransfer({ $, progress, signal, tempDir, log, preserve }) {
  const run = async (strings, ...values) => {
    let tail = '';
    const command = $.raw({ mirror: false, captureLimit: 1024 * 1024, ...(signal && { signal }) })(strings, ...values);
    const observe = chunk => {
      tail = (tail + String(chunk)).slice(-8192);
      progress.data(chunk);
    };
    command.on?.('stdout', observe);
    command.on?.('stderr', observe);
    const result = await command;
    if (Object.values(result.captureStatus || {}).some(status => status !== 'complete')) return { ...result, stderr: (result.stderr?.toString() ?? '') + '\n' + tail };
    return result;
  };
  let transfer = 0;
  let betweenTransfers = false;
  const begin = async () => {
    try {
      signal?.throwIfAborted();
      await assertEmptyCloneTarget(tempDir);
      signal?.throwIfAborted();
    } catch (error) {
      if (transfer) progress.failed(signal?.aborted ? 'CANCELLED' : 'INVALID_DESTINATION');
      throw error;
    }
    betweenTransfers = false;
    progress.begin(++transfer);
  };
  const clone = (strings, ...values) =>
    ghWithRateLimitRetry(() => routeClone(run, strings, values), {
      label: '$gh (gh repo clone)',
      log,
      // A clone only reads the remote. Keep the local destination under the
      // checkout owner's single-attempt verification and preservation policy.
      retryTruncatedReply: true,
      transientMaxAttempts: 1,
      beforeRateLimitRetry: async () => {
        betweenTransfers = true;
        try {
          await preserve();
        } catch (error) {
          progress.failed('PRESERVATION_FAILED');
          throw error;
        }
      },
      signal,
      onRateLimitWait: delay => progress.retry('RATE_LIMIT', delay),
      afterRateLimitWait: begin,
    });
  return {
    begin,
    clone,
    get betweenTransfers() {
      return betweenTransfers;
    },
  };
}
