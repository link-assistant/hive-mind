import { killDelta } from '../../../recovery/oom.mjs';
import { commentUrlFor, commentIdFor } from '../../git-hosting/hosts.mjs';
import { observeMemory, publishMemoryReports } from '../../sessions/memory-report.mjs';

export function freshInterruption(result) {
  const error = result?.errorInfo;
  const delta = killDelta(error?.cgroupMemory?.before, error?.cgroupMemory?.after);
  return !result?.success && !result?.limitReached && (Number(result?.exitCode ?? error?.exitCode) === 137 || (result?.signal ?? error?.signal) === 'SIGKILL') && delta > 0 && error?.oomKillDelta === delta;
}

export function monitorOwnsInterruption(result, env = process.env) {
  return Boolean(env.HIVE_MIND_PARENT_SESSION_ID && freshInterruption(result));
}

export function toolMemoryReport({ result, used, maxAttempts, at, target, post, managed, attach }) {
  if (!freshInterruption(result)) return null;
  const { before, after } = result.errorInfo.cgroupMemory;
  const session = { memoryKillBaseline: before?.oomKills, killRecoveryAttempts: used };
  const item = observeMemory(session, { cgroupMemory: after }, { exitCode: 137, attach, now: at });
  item.interrupted = true;
  item.maxAttempts = maxAttempts;
  item.recovery = used + 1;
  const send = async () => {
    if (!managed && target)
      await publishMemoryReports(session, {
        pullRequestUrl: target,
        publish: !post
          ? undefined
          : async ({ body, commentUrl, receipt, reconcile }) => {
              // A custom write-only transport cannot search for a lost receipt.
              if (reconcile && !commentUrl) return { posted: false };
              const posted = await post(body + '\n\n<!-- hive-receipt ' + receipt + ' -->', commentIdFor(target, commentUrl));
              return { posted: posted?.ok === true && !posted.error, url: posted?.commentId ? commentUrlFor(target, posted.commentId) : null };
            },
      });
  };
  return { item, send };
}
