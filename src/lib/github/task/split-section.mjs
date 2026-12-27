export const TASK_SPLIT_MARKER_START = '<!-- hive-mind-task-split:start -->';
export const TASK_SPLIT_MARKER_END = '<!-- hive-mind-task-split:end -->';
/**
 * Issue #3684: the split section an earlier `/task --split` wrote into the
 * parent body, as `[{ number, title }]`, or null when the parent was never
 * split. A parent that has it is not split a second time.
 */
export function parseParentSplitSection(body) {
  const text = String(body || '');
  const start = text.indexOf(TASK_SPLIT_MARKER_START);
  const end = text.indexOf(TASK_SPLIT_MARKER_END);
  if (start < 0 || end <= start) return null;
  return text
    .slice(start + TASK_SPLIT_MARKER_START.length, end)
    .split('\n')
    .map(line => line.match(/^\s*- \[[ xX]\] #(\d+)\s*(.*)$/))
    .filter(Boolean)
    .map(match => ({ number: Number(match[1]), title: match[2].trim() }));
}
