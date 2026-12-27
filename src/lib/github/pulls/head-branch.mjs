export const readHeadBranch = (tryExecAsync, ref) => tryExecAsync('gh', ['pr', 'view', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--json', 'headRefName', '--jq', '.headRefName']);
