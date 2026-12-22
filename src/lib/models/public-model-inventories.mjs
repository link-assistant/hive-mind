/** Parse the catalogues shipped by the upstream CLIs without loading their code. */
export function readGeminiModelIds(source) {
  const valid = source.match(/\bVALID_GEMINI_MODELS\s*=\s*new Set\(\[([\s\S]*?)\]\)/u)?.[1];
  if (!valid) throw new Error('Gemini source omitted VALID_GEMINI_MODELS');
  const declarations = new Map([...source.matchAll(/^export (?:let|const) (\w+) =\s*(?:'([^']+)'|(\w+));/gmu)].map(([, key, literal, reference]) => [key, { literal, reference }]));
  function valueOf(key, visited = new Set()) {
    const entry = declarations.get(key);
    if (!entry || visited.has(key)) throw new Error(`Cannot resolve Gemini model constant ${key}`);
    visited.add(key);
    return entry.literal ?? valueOf(entry.reference, visited);
  }
  return valid
    .split(',')
    .map(key => key.trim())
    .filter(Boolean)
    .map(key => valueOf(key))
    .filter(id => id !== 'none' && !id.endsWith('-customtools'));
}

export const QWEN_PRESETS = ['alibaba-coding-plan', 'alibaba-token-plan', 'qwencloud-standard'];

export function readQwenModelIds(sources) {
  const models = sources.map((source, index) => {
    const list = source.match(/\bconst\s+\w+\s*:\s*ModelSpec\[\]\s*=\s*\[([\s\S]*?)^\s*\];/mu)?.[1];
    const ids = [...(list ?? '').matchAll(/\bid:\s*'([a-z0-9][a-z0-9_.-]*)'/giu)].map(match => match[1]);
    if (!ids.length) throw new Error(`Qwen Code ${QWEN_PRESETS[index]} preset omitted its model inventory`);
    return ids;
  });
  return [...new Set(['coder-model', ...models.flat()])];
}
