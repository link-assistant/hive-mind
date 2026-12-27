import { parseSubSessionSize } from '../cli/tasks/sub-session-size.mjs';

const positive = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
const tokens = value => (value % 1000 === 0 ? `${value / 1000}k tokens` : `${value.toLocaleString('en-US')} tokens`);

export function compactionReport(argv, usage = {}) {
  const config = argv._compaction || {};
  const window = positive(config.window) ?? positive(usage?.contextLimit);
  const fraction = positive(config.fraction) ?? (positive(config.pct) || 0) / 100;
  const configured = positive(config.limit) ?? positive(Math.round(window * fraction));
  const observed = positive(usage?.autoCompactTokenLimit);
  let request;
  try {
    request = parseSubSessionSize(argv.subSessionSize, { contextWindow: window });
  } catch {
    // Invalid input is never echoed into a public comment.
  }
  const requested = request?.tokens;
  const label = requested ? tokens(requested) : request?.kind === 'percent' ? `${request.percent}%` : null;
  const effective = observed ?? configured;
  if (!effective) return label ? `Auto-compaction requested at ${label}, threshold unknown` : 'Auto-compaction threshold unknown';

  const mismatch = (requested && requested !== effective) || (configured && configured !== effective);
  if (!mismatch) return `Auto-compaction at ${tokens(effective)}${observed ? '' : ' (configured)'}`;

  const details = [];
  if (label) details.push(`requested ${label}`);
  if (observed && configured && configured !== requested && configured !== observed) details.push(`configured ${tokens(configured)}`);
  details.push(`${observed ? 'observed' : 'configured'} ${tokens(effective)}`);
  return `⚠️ Auto-compaction: ${details.join(', ')}${config.capped ? ' (pricing-tier cap)' : ''}`;
}

// Inline transcripts can contain the CLI invocation as well as debug output.
// Keep the original command available in the diagnostic log on disk.
export const hideCompactionSettings = text => text.replace(/\b(?:(?:model_)?auto_compact_token_limit|CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE|model\.compressionThreshold|context\.autoCompactThreshold)=/gu, '[compaction setting]=');
