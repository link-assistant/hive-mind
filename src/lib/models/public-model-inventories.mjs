/** Parse the catalogues shipped by the upstream CLIs without loading their code. */
export function readGeminiModelIds(source) {
  const valid = source.match(/\bVALID_GEMINI_MODELS\s*=\s*new Set\(\[([\s\S]*?)\]\)/u)?.[1];
  if (!valid) throw new Error('Gemini source omitted VALID_GEMINI_MODELS');
  const declarations = new Map();
  for (const [, key, literal, reference] of source.matchAll(/^export (?:let|const) (\w+) =\s*(?:'([^']+)'|(\w+));/gmu)) {
    if (declarations.has(key)) throw new Error('Duplicate Gemini model constant');
    declarations.set(key, { literal, reference });
  }
  // An upstream alias chain is data. Walk it once without consuming one
  // stack frame per alias or revisiting shared suffixes for each model.
  function valueOf(key) {
    const visited = new Set();
    let current = key;
    for (;;) {
      const entry = declarations.get(current);
      if (!entry || visited.has(current)) throw new Error('Cannot resolve Gemini model constant');
      if (entry.literal !== undefined) {
        for (const alias of visited) declarations.set(alias, entry);
        return entry.literal;
      }
      visited.add(current);
      current = entry.reference;
    }
  }
  const ids = valid
    .split(',')
    .map(key => key.trim())
    .filter(Boolean)
    .map(key => valueOf(key))
    .filter(id => id !== 'none' && !id.endsWith('-customtools'));
  if (!ids.length) throw new Error('Gemini source omitted its visible model inventory');
  return ids;
}

export const QWEN_PRESETS = ['alibaba-coding-plan', 'alibaba-token-plan', 'qwencloud-standard'];

export function readQwenModelIds(sources) {
  if (!Array.isArray(sources) || sources.length !== QWEN_PRESETS.length) throw new Error('Qwen Code requires every preset inventory');
  const models = QWEN_PRESETS.map((preset, index) => {
    const source = sources[index];
    if (typeof source !== 'string') throw new Error(`Qwen Code ${preset} preset omitted its source`);
    const list = source.match(/\bconst\s+\w+\s*:\s*ModelSpec\[\]\s*=\s*\[([\s\S]*?)^\s*\];/mu)?.[1];
    const ids = [...(list ?? '').matchAll(/\bid:\s*'([a-z0-9][a-z0-9_.-]*)'/giu)].map(match => match[1]);
    if (!ids.length) throw new Error(`Qwen Code ${preset} preset omitted its model inventory`);
    return ids;
  });
  return [...new Set(['coder-model', ...models.flat()])];
}
