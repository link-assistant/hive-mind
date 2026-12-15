import { parseSubSessionSize } from './sub-session-size.lib.mjs';

const numeric = value => (Number(value) > 0 && Number.isFinite(Number(value)) ? Number(value) : 'unknown');

export function compactionReport(argv, usage = {}) {
  const config = argv._compaction || {};
  let requested = 'unknown';
  try {
    const parsed = parseSubSessionSize(argv.subSessionSize);
    requested = parsed.kind === 'default' ? 'default' : parsed.raw;
  } catch {
    // Invalid input is never echoed into a public comment.
  }
  const source = argv._subSessionExplicit === false || argv.subSessionSize == null ? 'default' : '--sub-session-size';
  const lines = [`Autocompaction requested ${requested} (${source})`];
  const basis = config.capped ? 'pricing-tier cap' : requested.endsWith('%') ? 'model window' : source;
  if (argv.tool === 'codex') {
    lines.push(`Configured model_auto_compact_token_limit=${numeric(config.limit)} (${basis})`);
    lines.push(`Observed auto_compact_token_limit=${numeric(usage?.autoCompactTokenLimit)} (vendor diagnostic)`);
    lines.push(usage?.subSessionEvidence || 'Partial sub-session history (no boundary evidence)');
  } else if (!argv.tool || argv.tool === 'claude') {
    const window = numeric(config.window);
    const pct = numeric(config.pct);
    lines.push(`Configured CLAUDE_CODE_AUTO_COMPACT_WINDOW=${window}, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${pct} (${basis})`);
    if (Number.isFinite(window * pct)) lines.push(`Configured trigger ≈${Math.round((window * pct) / 100)} tokens`);
  } else if (['gemini', 'qwen'].includes(argv.tool) && config.fraction) {
    const key = argv.tool === 'gemini' ? 'model.compressionThreshold' : 'context.autoCompactThreshold';
    lines.push(`Configured ${key}=${config.fraction} (≈${Math.round(config.fraction * config.window)} tokens of ${config.window} model window after tier settings)`);
  } else lines.push('Configured threshold unknown (vendor default or unavailable)');
  return lines.join(' · ');
}
