export const TASK_SPLIT_MARKER_START = '<!-- hive-mind-task-split:start -->';
export const TASK_SPLIT_MARKER_END = '<!-- hive-mind-task-split:end -->';

/**
 * Only a parent with no split markers is eligible for a new batch. A partial
 * record may already have live children, including on a different host.
 */
export function parseParentSplitSection(body) {
  const text = String(body || '');
  if (text.includes('<!-- hive-mind-task-split:pending')) throw new Error('Pending split. Verify the batch before using its hierarchy.');
  const start = text.indexOf(TASK_SPLIT_MARKER_START);
  const end = text.indexOf(TASK_SPLIT_MARKER_END);
  if (start < 0 && end < 0) return null;
  const invalid = () => {
    throw new Error('Incomplete or ambiguous Split Tasks section. Reconcile existing child issues and repair the section before retrying.');
  };
  if (start < 0 || end <= start || start !== text.lastIndexOf(TASK_SPLIT_MARKER_START) || end !== text.lastIndexOf(TASK_SPLIT_MARKER_END)) invalid();

  const children = new Map();
  for (const line of text.slice(start + TASK_SPLIT_MARKER_START.length, end).split('\n')) {
    const value = line.trim();
    if (!value || value === '## Split Tasks') continue;
    const match = value.match(/^- \[[ xX]\] #([1-9]\d*)(?:\s+(.*))?$/);
    const number = Number(match?.[1]);
    if (!Number.isSafeInteger(number) || children.has(number)) invalid();
    children.set(number, { number, title: match[2]?.trim() ?? '' });
  }
  if (!children.size) invalid();
  return [...children.values()];
}
