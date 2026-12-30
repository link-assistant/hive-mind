import { stageAgentChanges, ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../../ai-tool-scratch.mjs';
import { submoduleStatus } from '../../../git/submodules.mjs';
import { gitObjectId, gitOutput } from '../../../git/verified-output.mjs';
import { verifyPreservationPush } from '../../../git/critical-error-commit.mjs';

const runner = ($, cwd) => $({ cwd, mirror: false, signal: AbortSignal.timeout(60000), captureLimit: 8 * 1024 * 1024 });

async function unverified(log, phase, error) {
  const reason = ['EACCES', 'ENOENT', 'ENOSPC', 'ETIMEDOUT'].includes(error?.code) ? ' (' + error.code + ')' : '';
  const failure = Object.assign(new Error('Could not verify Git ' + phase + reason + '. Retain the checkout and inspect local and remote changes before retrying.'), { code: 'WORKSPACE_UNVERIFIED', phase });
  try {
    await log(failure.message, { level: 'warning' });
  } catch {
    failure.logFailed = true;
  }
  throw failure;
}

export async function inspectAgentWork({ tempDir, $, log }) {
  try {
    const git = runner($, tempDir);
    if (gitOutput(await git`git rev-parse --show-prefix`, 'repository root').trim()) throw new Error('Not a repository root');
    const ignored = await ensureAiToolScratchIgnored(tempDir, log);
    if (!ignored.applied) await log('Git scratch exclusions unavailable. Filtering workspace paths directly.', { verbose: true });
    const result = await git`git status --porcelain --untracked-files=all --no-renames`;
    const text = gitOutput(result, 'status');
    // Git can report inaccessible directories on stderr and still exit zero.
    if (result.stderr?.toString().trim()) throw new Error('Incomplete status');
    const status = filterAiToolScratchFromStatus(text);
    const nested = await submoduleStatus({ tempDir, $ });
    return { changes: [...(status ? status.split('\n') : []), ...nested], nested };
  } catch (error) {
    return unverified(log, 'status', error);
  }
}

async function commitWork({ tempDir, $, log, branchName, message }) {
  let phase = 'branch';
  try {
    const git = runner($, tempDir);
    const ref = 'refs/heads/' + branchName;
    const checkBranch = async () => {
      if (!branchName || gitOutput(await git`git symbolic-ref -q HEAD`, 'branch').trim() !== ref) throw new Error('Wrong branch');
      return gitObjectId(await git`git rev-parse --verify HEAD^{commit}`, 'HEAD');
    };
    const parent = await checkBranch();
    phase = 'staging';
    gitOutput(await stageAgentChanges({ $, tempDir, log }), phase);
    if ((await checkBranch()) !== parent) throw new Error('Checkout changed');
    phase = 'commit';
    gitOutput(await git`git commit -m ${message}`, phase);
    const commit = await checkBranch();
    if (commit === parent || gitOutput(await git`git rev-list --parents -1 HEAD`, phase).trim() !== commit + ' ' + parent) throw new Error('Unexpected commit');
    await log('✅ Changes committed successfully');
    phase = 'push';
    const published = await verifyPreservationPush({
      commit,
      ref,
      send: async () => {
        try {
          return await runner($, tempDir)`git push origin ${commit + ':' + ref}`;
        } catch {
          // A lost acknowledgement still needs readback, never a blind replay.
          return { code: 1, unconfirmed: true };
        }
      },
      read: () => runner($, tempDir)`git ls-remote --refs origin ${ref}`,
    });
    if (!published.verified) throw new Error('Unconfirmed publication');
    await log('✅ Changes pushed successfully');
    phase = 'post-commit status';
    if ((await checkBranch()) !== commit || (await inspectAgentWork({ tempDir, $, log })).changes.length) throw new Error('Checkout changed');
  } catch (error) {
    return unverified(log, phase, error);
  }
}

export const createUncommittedChangesCheck =
  (name, defaultLog = async () => {}) =>
  async (tempDir, owner, repo, branchName, $, log = defaultLog, autoCommit = false, autoRestartEnabled = true) => {
    await log('\n🔍 Checking for uncommitted changes...');
    const { changes, nested } = await inspectAgentWork({ tempDir, $, log });
    if (!changes.length) {
      await log('✅ No uncommitted changes found');
      return false;
    }
    await log('📝 Found uncommitted changes');
    await log('Changes:');
    for (const line of changes) await log('   ' + line);
    if (autoCommit && !nested.length) {
      await log('💾 Auto-committing changes (--auto-commit-uncommitted-changes is enabled)...');
      const attribution = name === 'agent-commander' ? 'through agent-commander' : 'by ' + name;
      await commitWork({ tempDir, $, log, branchName, message: 'Auto-commit: Changes made ' + attribution + ' during problem-solving session' });
      return false;
    }
    if (autoRestartEnabled) {
      await log('\n⚠️  IMPORTANT: Uncommitted changes detected!');
      await log('   ' + name + ' made changes that were not committed.');
      await log('🔄 AUTO-RESTART: Restarting ' + name + ' to handle uncommitted changes...');
      await log('   ' + name + ' will review the changes and decide what to commit.\n');
      return true;
    }
    if (autoCommit) return unverified(log, 'submodule preservation');
    await log('\n⚠️  Uncommitted changes detected but auto-restart is disabled.');
    await log('   Use --auto-restart-on-uncommitted-changes to enable or commit manually.\n');
    return false;
  };
