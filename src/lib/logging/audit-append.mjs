// A failed append may have written a prefix. Never replay the batch blindly
// or expose the path, event text or arbitrary exception in a public warning.
const codes = new Set(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EIO', 'EBADF', 'EFBIG', 'EROFS', 'ENOENT', 'EMFILE', 'ENFILE', 'ENOTDIR', 'EISDIR']);
export function appendFailure(error, phase, count) {
  const code = error?.code ?? (typeof error?.message === 'string' && error.message.match(/^([A-Z]+):/)?.[1]);
  return Object.freeze({ phase, code: codes.has(code) ? code : 'unknown', count, effect: 'unknown' });
}

export function appendWarning({ phase, code, count }) {
  return 'Audit write unverified (' + phase + ', ' + code + ', ' + count + (count === 1 ? ' record' : ' records') + '). Check storage and reconcile the log before replay.';
}
