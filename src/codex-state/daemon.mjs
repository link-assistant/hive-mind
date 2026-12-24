import { freshUsage } from './limit-recovery.mjs';

export const revokedOAuth = text => /refresh token (?:was |has been )?revoked|invalidated oauth|token_revoked/i.test(text);

export async function diagnoseRevocation(verify = freshUsage) {
  let result;
  try {
    result = await verify();
  } catch {
    /* Never include provider errors in authentication reports. */
  }
  if (result?.success && result.source !== 'router') {
    return 'Stored Codex login verified independently. The Codex app-server daemon may still be using a revoked credential. Restart it with `codex app-server daemon restart`, then reopen the client and verify account access. Keep the fresh login. See https://github.com/openai/codex/issues/69820 and https://github.com/openai/codex/issues/54184.';
  }
  return 'Codex authentication could not be verified. Check the stored login with codex login status and reauthenticate if needed. No credentials were removed.';
}

// Never forward a provider diagnostic, including a split chunk, to verbose
// logs, traces, comments, or retry classification. Ordinary task output that
// quotes the same wording is not an authentication failure.
export function filterAuthErrors(text, source, onRevoked) {
  return text
    .split('\n')
    .map(line => {
      if (!revokedOAuth(line)) return line;
      if (source === 'stdout') {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return '[Codex authentication diagnostic withheld]';
        }
        if (!['error', 'turn.failed', 'stream.error'].includes(event.type)) return line;
      }
      onRevoked();
      return '[Codex authentication diagnostic withheld]';
    })
    .join('\n');
}

export async function failRevokedLogin(log) {
  const message = await diagnoseRevocation();
  await log(message, { level: 'error' });
  const error = new Error(message);
  error.isAuthError = true;
  throw error;
}
