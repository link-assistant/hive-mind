import { wrapRunnerWithTransientRetry } from '../operation-retry.mjs';

export const publishRecoveryNotice = ({ runCommand, canEdit, comment, target, pullRequestUrl, bodyFile }) => wrapRunnerWithTransientRetry(runCommand)('gh', canEdit ? ['api', `repos/${comment[1]}/${comment[2]}/issues/comments/${comment[5]}`, '--method', 'PATCH', '--input', bodyFile, '--jq', '.html_url'] : [target?.[3] === 'issues' ? 'issue' : 'pr', 'comment', pullRequestUrl, '--body-file', bodyFile]);
