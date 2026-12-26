// Delivery is a separate stream. An API response must never advance worker phase.
export function reportGitHubDelivery(ok, write = console.log, now = Date.now()) {
  try {
    write(`[HIVE-MIND GITHUB] ${new Date(now).toISOString()} ${ok ? 'delivered' : 'unconfirmed'}`);
  } catch {
    // Failure to log a POST must not cause another POST.
  }
}

export function observeDelivery(info, text, persist, now) {
  let changed = false;
  for (const line of String(text || '').split('\n')) {
    const mark = /^(?:\[[^\]]*\] )*\[HIVE-MIND GITHUB\] (\S+) (delivered|unconfirmed)\r?$/.exec(line);
    if (!mark) continue;
    const time = Date.parse(mark[1]);
    if (!Number.isFinite(time) || time > now + 60000 || time <= Date.parse(info.githubDelivery?.at)) continue;
    const at = new Date(time).toISOString();
    info.githubDelivery = { at, state: mark[2], deliveredAt: mark[2] === 'delivered' ? at : info.githubDelivery?.deliveredAt };
    changed = true;
  }
  if (changed) persist();
}
