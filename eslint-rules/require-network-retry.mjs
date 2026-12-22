import { gitSubcommand } from '../src/lib/github/operation-retry.mjs';
import { staticArgv } from './github-operation-detect.mjs';

// Look at individual transport calls. Importing a wrapper elsewhere in the
// file does not protect a direct fetch or a clone into a dirty destination.
const nameOf = node => (node.type === 'MemberExpression' ? (node.computed ? node.property.value : node.property.name) : node.name);
const textOf = node => (node?.type === 'TemplateLiteral' ? node.quasis.map(q => q.value.raw).join('_') : node?.value);

function commandText(node, scopeOf) {
  if (node.type === 'TaggedTemplateExpression') return textOf(node.quasi).trim();
  const [first, second] = node.arguments;
  const executor = nameOf(node.callee);
  const tool = textOf(first) || executor;
  if (['git', 'gh', 'curl', 'wget'].includes(tool)) {
    const argv = staticArgv(tool === executor ? first : second, scopeOf);
    return argv ? `${tool} ${argv.join(' ')}` : '';
  }
  return /^(?:exec|run|spawn)/i.test(executor) ? String(tool).trim() : '';
}

function missingDownloadRetry(command) {
  if (!/^(?:curl|wget)\s/.test(command) || /\s--(?:version|help)(?:\s|$)/.test(command)) return false;
  return command.startsWith('curl') ? !/\s--retry(?:\s+|=)[1-9]\d*(?:\s|$)/.test(command) : !/\s(?:--tries(?:\s+|=)|-t\s*)(?:[2-9]|[1-9]\d+)(?:\s|$)/.test(command);
}

// The operation has to be deferred until the wrapper invokes its callback.
// retryNetwork(fetch(url)) starts a single request before the retry loop.
function isDeferred(node, wrapper, index) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!['ArrowFunctionExpression', 'FunctionExpression'].includes(parent.type)) continue;
    const call = parent.parent;
    if (call.type === 'CallExpression' && nameOf(call.callee) === wrapper && call.arguments[index] === parent) return true;
  }
  return false;
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      http: 'Use fetchWithRetry, fetchJsonWithRetry or retryNetwork. Document an existing bounded loop with // network-retry-ok: <reason>.',
      download: 'Use bounded retries for downloads (--retry for curl, --tries for wget). Document intentional single-shot operations with // network-retry-ok: <reason>.',
      clone: 'Use cloneRepository or retryFreshClone so a partial checkout is cleaned before retrying.',
    },
  },
  create(context) {
    const source = context.sourceCode;
    const transports = new Set(['fetch', 'fetchImpl', 'fetchFn']);
    const clients = new Set(['http', 'https']);
    function check(node) {
      let messageId;
      const command = commandText(node, arg => source.getScope(arg));
      if (gitSubcommand(command) === 'clone' || /^gh\s+repo\s+clone(?:\s|$)/.test(command)) messageId = 'clone';
      else if (missingDownloadRetry(command)) messageId = 'download';
      else if (node.type === 'CallExpression') {
        const name = nameOf(node.callee);
        if (transports.has(name) || (clients.has(node.callee.object?.name) && ['request', 'get'].includes(name))) messageId = 'http';
      }
      if (!messageId) return;
      if (messageId === 'clone' ? isDeferred(node, 'retryFreshClone', 1) : isDeferred(node, 'retryNetwork', 0)) return;
      if (source.getAllComments().some(comment => comment.loc.end.line === node.loc.start.line - 1 && /^\s*network-retry-ok:\s*\S/.test(comment.value))) return;
      context.report({ node, messageId });
    }
    return {
      ImportDeclaration(node) {
        if (['undici', 'node-fetch'].includes(node.source.value)) {
          for (const specifier of node.specifiers) {
            if (specifier.imported?.name === 'fetch' || (node.source.value === 'node-fetch' && specifier.type === 'ImportDefaultSpecifier')) transports.add(specifier.local.name);
          }
        }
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
