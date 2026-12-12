import { extractResetTime } from '../../usage-limit.lib.mjs';

/** Select the highest-used active model group for each window. */
export function parseAntigravityQuotaReport(report, observedAt = Date.now()) {
  const windows = {};
  for (const line of report.split(/\r?\n/)) {
    const row = line.trim().match(/^(.+?)\s+(Five Hour|Weekly) Limit Remaining\s+(\d+(?:\.\d+)?)%(?:\s+(.*))?$/i);
    if (!row) continue;

    const [, modelGroup, window, remaining, reset] = row;
    if (Number(remaining) > 100) continue;
    const resetsAt = extractResetTime(reset, observedAt);
    if (resetsAt && Date.parse(resetsAt) <= observedAt) continue;

    const key = window.toLowerCase() === 'weekly' ? 'allModels' : 'currentSession';
    const percentage = 100 - Number(remaining);
    const current = windows[key];
    if (!current || percentage > current.percentage || (percentage === current.percentage && resetsAt && (!current.resetsAt || resetsAt > current.resetsAt))) {
      windows[key] = { percentage, resetsAt, modelGroup };
    }
  }
  return windows;
}
