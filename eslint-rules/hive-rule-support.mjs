/**
 * Shared pieces of the `hive/*` lint rules: reasoned inline exceptions and
 * per-file baselines for findings that existed before a rule was introduced.
 *
 * Every baseline entry carries the reason the file may keep its findings
 * (issue #3278): `{ 'src/file.mjs': { count: 2, reason: '…' } }`.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/3206
 * @see https://github.com/link-assistant/hive-mind/issues/3278
 */

/** JSON-schema fragment for a `baseline: { 'src/file.mjs': { count, reason } }` option. */
export const BASELINE_SCHEMA = {
  type: 'object',
  additionalProperties: {
    type: 'object',
    properties: {
      count: { type: 'integer', minimum: 1 },
      reason: { type: 'string', pattern: '\\S' },
    },
    required: ['count', 'reason'],
    additionalProperties: false,
  },
};

/**
 * True when the line of `node`, or a comment-only line right above it,
 * carries `// <marker>: <reason>` (the reason is required).
 *
 * @param {import('eslint').SourceCode} sourceCode
 * @param {import('estree').Node} node
 * @param {string} marker - e.g. `hive-sync-ok`
 */
export function hasReasonedMarker(sourceCode, node, marker, { inline = true } = {}) {
  const pattern = new RegExp(`(?:^|\\s)${marker}:\\s*\\S`);
  const line = node.loc.start.line;
  return sourceCode.getAllComments().some(comment => {
    if (comment.type !== 'Line' || !pattern.test(comment.value)) return false;
    const { line: at, column } = comment.loc.start;
    return (inline && at === line) || (at === line - 1 && !sourceCode.lines[at - 1].slice(0, column).trim());
  });
}

/**
 * Path of the linted file relative to the working directory, POSIX separators.
 *
 * @param {import('eslint').Rule.RuleContext} context
 */
export function relativeFilename(context) {
  const cwd = (context.cwd || process.cwd()).replace(/\\/g, '/');
  const filename = (context.filename || '').replace(/\\/g, '/');
  return filename.startsWith(`${cwd}/`) ? filename.slice(cwd.length + 1) : filename;
}

/**
 * The variable an identifier refers to, looking outward from its scope.
 *
 * @param {import('eslint').SourceCode} sourceCode
 * @param {import('estree').Identifier} identifier
 * @returns {import('eslint').Scope.Variable|null}
 */
export function findVariable(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
  return null;
}

/**
 * Collect findings during traversal and report them at the end of the file,
 * unless the file is within its baseline count.
 *
 * @param {import('eslint').Rule.RuleContext} context
 * @param {Record<string, { count: number, reason: string }>} baseline
 * @returns {{ add: (finding: { node: object, data: object }) => void, flush: () => void }}
 */
export function createBaselineReporter(context, baseline = {}) {
  const allowed = baseline[relativeFilename(context)]?.count ?? 0;
  const findings = [];
  return {
    add(finding) {
      findings.push(finding);
    },
    flush() {
      if (findings.length <= allowed) return;
      for (const { node, data } of findings) {
        if (allowed === 0) context.report({ node, messageId: 'violation', data });
        else context.report({ node, messageId: 'overBaseline', data: { ...data, allowed: String(allowed), count: String(findings.length) } });
      }
    },
  };
}

// Do not treat obj[variable] as a literal method named "variable".
export function staticMemberName(node) {
  if (node?.type !== 'MemberExpression') return null;
  if (!node.computed) return node.property.name;
  return node.property.type === 'Literal' ? node.property.value : null;
}

// Resolve named imports by scope, including aliases shadowed in a local function.
export function importedName(sourceCode, identifier, builtin) {
  const definition = findVariable(sourceCode, identifier)?.defs.find(def => def.node.type === 'ImportSpecifier');
  if (!definition || (builtin && definition.parent.source.value.replace(/^node:/, '') !== builtin)) return null;
  return definition.node.imported.name ?? definition.node.imported.value;
}
