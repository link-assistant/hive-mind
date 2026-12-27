import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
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

// The managed daemon is outside the task's process tree. Read only new,
// recent diagnostics from stock Codex's current and legacy stderr files.
// No provider text or identity leaves this function.
export function daemonProbe(home, { verify = freshUsage, warn = console.warn, now = Date.now } = {}) {
  const offsets = new Map();
  let next = 0;
  let checking = false;
  return async () => {
    if (checking || now() < next) return;
    checking = true;
    next = now() + 5000;
    try {
      for (const name of ['daemon.stderr.log', 'app-server.stderr.log']) {
        const path = join(home, 'app-server-daemon', name);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
        if (!file) continue;
        let revoked = false;
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || now() - stat.mtimeMs > 60000) continue;
          const previous = offsets.get(name);
          const from = previous?.ino === stat.ino && previous.size <= stat.size ? previous.size : 0;
          const bytes = Math.min(16384, stat.size - from);
          if (!bytes) continue;
          const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, stat.size - bytes);
          offsets.set(name, { ino: stat.ino, size: stat.size });
          revoked = revokedOAuth(buffer.toString('utf8', 0, bytesRead));
        } finally {
          await file.close();
        }
        if (revoked) {
          next = now() + 60000;
          warn(await diagnoseRevocation(verify));
          break;
        }
      }
    } finally {
      checking = false;
    }
  };
}
