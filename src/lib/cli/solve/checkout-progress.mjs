// Only allow structured Git counters through to status and diagnostics.
const steps = ['Enumerating objects', 'Counting objects', 'Compressing objects', 'Receiving objects', 'Resolving deltas', 'Updating files'];
const stepPattern = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):\s+(\d{1,3})%\s*\((\d{1,12})\/(\d{1,12})\)(?:, ([\d.]{1,15} [KMGT]?i?B) \| ([\d.]{1,15} [KMGT]?i?B\/s))?/u;
const safeName = value => (typeof value === 'string' && value.length <= 200 && /^[\w.-]+(?:\/[\w.-]+)+$/u.test(value) ? value : null);
export const checkoutPhases = ['cloning', 'clone-retry', 'clone-failed', 'reusing', 'fetching', 'checkout'];
export function checkoutProgress({ repository, emit, remaining, now = Date.now }) {
  const since = new Date(now()).toISOString();
  const common = { since, repository: safeName(repository) };
  let counters = {};
  let attempt = 0;
  let last = -Infinity;
  let remainder = '';
  const publish = (phase, extra = {}) => emit({ phase, ...common, ...(remaining && { retryDeadline: new Date(now() + remaining()).toISOString() }), attempt, at: new Date(now()).toISOString(), ...extra });
  return {
    begin(number) {
      counters = {};
      attempt = number;
      last = -Infinity;
      remainder = '';
      publish('cloning');
    },
    pack(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes <= (counters.packBytes || 0)) return;
      counters = { ...counters, packBytes: bytes, transferAt: new Date(now()).toISOString() };
      publish('cloning', counters);
    },
    data(chunk) {
      const rows = (remainder + String(chunk)).split(/[\r\n]/u);
      remainder = rows.pop().slice(-256);
      for (const row of rows) {
        const match = stepPattern.exec(row);
        if (!match || Number(match[2]) > 100 || now() - last < 10000) continue;
        last = now();
        counters = { ...counters, step: match[1], percent: Number(match[2]), objects: Number(match[3]), total: Number(match[4]), bytes: match[5], rate: match[6], transferAt: new Date(last).toISOString() };
        publish('cloning', counters);
      }
    },
    retry(reason, delay) {
      publish('clone-retry', { ...counters, reason, nextCheck: new Date(now() + delay).toISOString() });
    },
    failed(reason) {
      publish('clone-failed', { ...counters, reason });
    },
    verified() {
      publish('checkout', { cloneMs: Math.max(0, now() - Date.parse(since)) });
    },
  };
}
export function checkoutStatus(event, now, label) {
  if (!checkoutPhases.includes(event?.phase)) return null;
  const age = from => Math.max(0, Math.floor((now - Date.parse(from)) / 1000)) || 0;
  const repo = safeName(event.repository);
  const parts = [label(event.phase)];
  if (repo) parts.push('`' + repo + '`');
  if (Number.isSafeInteger(event.attempt)) parts.push('#' + event.attempt);
  if (event.phase === 'cloning' || event.transferAt) {
    parts.push(age(event.since) + 's');
    if (steps.includes(event.step) && Number.isSafeInteger(event.percent)) {
      parts.push(event.step + ' ' + event.percent + '%');
      if (Number.isSafeInteger(event.objects) && Number.isSafeInteger(event.total)) parts.push(event.objects + '/' + event.total);
      if (/^[\d.]{1,15} [KMGT]?i?B$/u.test(event.bytes) && /^[\d.]{1,15} [KMGT]?i?B\/s$/u.test(event.rate)) parts.push(event.bytes + ' | ' + event.rate);
    }
    if (Number.isSafeInteger(event.packBytes) && event.packBytes > 0) parts.push('Pack ' + event.packBytes + ' bytes');
    if (event.transferAt) parts.push(label('last_transfer') + ' ' + age(event.transferAt) + 's');
    if (!event.transferAt || age(event.transferAt) >= 30) parts.push(label('silent'));
  }
  if (event.phase !== 'checkout' && Number.isFinite(Date.parse(event.retryDeadline))) parts.push('Retry deadline ' + new Date(event.retryDeadline).toISOString());
  if (event.phase === 'clone-retry' && Number.isFinite(Date.parse(event.nextCheck))) parts.push(new Date(event.nextCheck).toISOString());
  if (['clone-retry', 'clone-failed'].includes(event.phase) && /^[A-Z_]{1,40}$/u.test(event.reason)) parts.push(event.reason.replaceAll('_', ' '));
  if (Number.isSafeInteger(event.cloneMs)) parts.push(label('clone_time') + ' ' + (event.cloneMs / 1000).toFixed(1) + 's');
  return parts.join(' · ');
}
