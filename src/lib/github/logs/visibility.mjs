import { completeGitOutput } from '../../git/verified-output.mjs';
import { QUIET_PROBE } from '../../runtime/quiet-probe.mjs';
import { probeCommand } from '../../runtime/probe-deadline.mjs';

// Publication requires explicit evidence. The default used to decide
// whether to keep a local workspace is unsafe for publishing attachments.
export async function readLogVisibility($, owner, repo) {
  const result = await probeCommand($, { ...QUIET_PROBE, signal: AbortSignal.timeout(15000) })`gh api repos/${owner}/${repo} --jq .visibility`;
  const visibility = completeGitOutput(result) && result.stdout?.toString().trim();
  return ['public', 'private', 'internal'].includes(visibility) ? visibility : null;
}
