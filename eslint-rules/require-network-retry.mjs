// Look at individual transport calls. Importing a wrapper elsewhere in the
// file does not protect a direct fetch or a clone into a dirty destination.
const nameOf = node => (node.type === 'MemberExpression' ? (node.computed ? node.property.value : node.property.name) : node.name);
const textOf = node => (node?.type === 'TemplateLiteral' ? node.quasis.map(q => q.value.raw).join('_') : node?.value);

function isClone(node) {
  if (node.type === 'TaggedTemplateExpression') return /^(?:git clone|gh repo clone)\s/.test(textOf(node.quasi).trim());
  const [first, second] = node.arguments;
  const tool = textOf(first) || nameOf(node.callee);
  const args = first?.type === 'ArrayExpression' ? first : second;
  if (tool === 'git' || tool === 'gh') {
    const argv = args?.elements?.map(textOf);
    return tool === 'git' ? argv?.[0] === 'clone' : argv?.[0] === 'repo' && argv[1] === 'clone';
  }
  return /^(?:exec|run|spawn)/i.test(nameOf(node.callee)) && /^(?:git clone|gh repo clone)\s/.test(String(tool).trim());
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      http: 'Use fetchWithRetry, fetchJsonWithRetry or retryNetwork. Document an existing bounded loop with // network-retry-ok: <reason>.',
      clone: 'Use cloneRepository or retryFreshClone so a partial checkout is cleaned before retrying.',
    },
  },
  create(context) {
    const source = context.sourceCode;
    const transports = new Set(['fetch', 'fetchImpl', 'fetchFn']);
    const clients = new Set(['http', 'https']);
    function check(node) {
      let messageId;
      if (isClone(node)) messageId = 'clone';
      else if (node.type === 'CallExpression') {
        const name = nameOf(node.callee);
        if (transports.has(name) || (clients.has(node.callee.object?.name) && ['request', 'get'].includes(name))) messageId = 'http';
      }
      if (!messageId) return;
      const wrapper = messageId === 'clone' ? 'retryFreshClone' : 'retryNetwork';
      if (source.getAncestors(node).some(parent => parent.type === 'CallExpression' && nameOf(parent.callee) === wrapper)) return;
      if (source.getAllComments().some(comment => comment.loc.end.line === node.loc.start.line - 1 && /^\s*network-retry-ok:\s*\S/.test(comment.value))) return;
      context.report({ node, messageId });
    }
    return {
      ImportDeclaration(node) {
        if (!/^(?:node:)?https?$/.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') clients.add(specifier.local.name);
          else if (['get', 'request'].includes(specifier.imported.name)) transports.add(specifier.local.name);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && node.init && transports.has(nameOf(node.init))) transports.add(node.id.name);
      },
      CallExpression: check,
      TaggedTemplateExpression: check,
    };
  },
};
