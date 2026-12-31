/** Reject blocking primitives at the reference, before a wrapper can alias them. */
import { getPropertyName, getStaticValue, ReferenceTracker } from '@eslint-community/eslint-utils';

import { loaderArgument, moduleLoaderPredicate } from './bot-import-closure.mjs';

const isBlocking = name => typeof name === 'string' && (/Sync$/.test(name) || ['execSyncWithRetry', 'loadEnvFile', 'syncSleep', 'busyWait', 'spinWait', 'readFileBlocking', 'blockUntil'].includes(name));
const blockingModule = /^(?:(?:node|bun):sqlite|better-sqlite3|sync-request|sync-fetch|sync-rpc|deasync|sleep|sync-mysql|sqlite-sync)(?:\/|$)/;
const flush = /^flush(?:Snapshot|Events)?Sync$/;

// Node discards every asynchronous write scheduled by an exit listener.
// The existing final drains are the only remaining synchronous file operations.
// Dispatch to a drain from a live handler is itself a violation.
function finalDrain(context, node, name) {
  const file = '/' + context.filename.replaceAll('\\', '/');
  const ancestors = context.sourceCode.getAncestors(node);
  const fn = ancestors.findLast(item => /Function/.test(item.type));
  if (!fn) return false;
  const parent = fn.parent;
  if (parent.type === 'CallExpression' && parent.callee.object?.name === 'process' && ['on', 'once'].includes(parent.callee.property?.name) && parent.arguments[0]?.value === 'exit') return flush.test(name) || name === 'rmSync';
  const owner = fn.id?.name || parent.key?.name || parent.id?.name;
  if (file.endsWith('/src/lib.mjs') && owner === 'flushPendingRecord') return ['appendFileSync', 'chmodSync'].includes(name);
  if (!file.endsWith('/src/lib/sessions/store.mjs') && !file.endsWith('/src/lib/telegram/state/logger.mjs')) return false;
  if (flush.test(name)) return owner === 'flushSync' || ancestors.some(item => item.type === 'IfStatement' && item.test.name === 'exiting');
  return flush.test(owner) && ['mkdirSync', 'readFileSync', 'writeFileSync', 'renameSync', 'appendFileSync'].includes(name);
}

export default {
  meta: { type: 'problem', docs: { description: 'Keep blocking operations off bot event loops' }, schema: [], messages: { violation: "'{{name}}' can block polling. Use asynchronous I/O or a bounded worker.", suppression: 'Bot blocking checks cannot be suppressed.' } },
  create(context) {
    const code = context.sourceCode;
    const report = (node, name) => context.report({ node, messageId: 'violation', data: { name } });
    function check(node, name) {
      if (isBlocking(name) && !finalDrain(context, node, name)) report(node, name);
    }
    let isLoader, isBuiltin;
    function checkModule(node, builtin = false) {
      if (node?.type === 'ConditionalExpression') {
        checkModule(node.consequent, builtin);
        checkModule(node.alternate, builtin);
        return;
      }
      if (!node) return;
      const specifier = getStaticValue(node, code.getScope(node))?.value;
      if (builtin && typeof specifier !== 'string') report(node, 'unresolved built-in module');
      else if (blockingModule.test(specifier) || (builtin && specifier === 'sqlite')) report(node, code.getText(node));
    }
    function loop(node) {
      const { body, test } = node;
      const empty = body.type === 'EmptyStatement' || (body.type === 'BlockStatement' && !body.body.length);
      const condition = test ? code.getText(test) : 'true';
      const spin = /Date\.now|performance\.now|hrtime|Atomics\.(?:load|compareExchange)/.test(condition);
      const unbounded = /^(?:true|1)$/.test(condition);
      const huge = /[<>]=?\s*(?:\d[\d_]{7,}|\d+e[789]\b|Infinity)/i.test(condition);
      if (!empty && !spin && !unbounded && !huge) return;
      if (!hasExit(body)) report(node, 'busy loop');
    }
    function hasExit(node, nested = false) {
      if (!node || /Function/.test(node.type)) return false;
      if (node.type === 'BreakStatement') return !nested;
      if (['AwaitExpression', 'YieldExpression', 'ReturnStatement', 'ThrowStatement'].includes(node.type)) return true;
      const inside = nested || /^(?:Switch|While|DoWhile|For|ForOf|ForIn)Statement$/.test(node.type);
      return code.visitorKeys[node.type].some(key => (Array.isArray(node[key]) ? node[key].some(child => hasExit(child, inside)) : hasExit(node[key], inside)));
    }
    return {
      Program(node) {
        isLoader = moduleLoaderPredicate(node);
        isBuiltin = moduleLoaderPredicate(node, { builtin: true });
        const tracker = new ReferenceTracker(code.getScope(node));
        const read = ReferenceTracker.READ;
        for (const reference of tracker.iterateGlobalReferences({
          Atomics: { wait: { [read]: true } },
        }))
          report(reference.node, reference.path.join('.'));
        for (const comment of code.getAllComments()) {
          if (/hive-sync-ok|eslint(?:-disable(?:-next-line|-line)?(?:\s*(?:--.*)?$|.*no-sync-in-bot-process)|\s+.*no-sync-in-bot-process)/.test(comment.value.trim())) context.report({ loc: comment.loc, messageId: 'suppression' });
        }
      },
      ImportDeclaration: node => checkModule(node.source),
      ImportExpression: node => checkModule(node.source),
      ExportAllDeclaration: node => checkModule(node.source),
      ExportNamedDeclaration: node => checkModule(node.source),
      ImportSpecifier(node) {
        const name = node.imported.name || node.imported.value;
        if (name === 'rmSync' && context.filename.endsWith('src/lib/formal-ai/runtime.mjs') && node.local.name === name) return;
        check(node, name);
      },
      ExportSpecifier(node) {
        if (node.local.name === 'setupUpstreamAndSync' && node.parent.source?.value === './fork-sync.mjs') return;
        check(node, node.local.name || node.local.value);
      },
      Property(node) {
        if (node.parent.type !== 'ObjectPattern') return;
        // Backward-compatible options key, the default probe uses promises.access.
        if (node.key.name === 'existsSync' && node.value.right?.name === 'pathExists' && node.value.left?.name === 'exists') return;
        const name = getPropertyName(node, code.getScope(node));
        check(node, name);
      },
      MemberExpression(node) {
        if (node.object.name === 'WebAssembly' && getPropertyName(node, code.getScope(node)) === 'Module') report(node, 'synchronous WebAssembly compilation');
        const name = getPropertyName(node, code.getScope(node));
        check(node, name);
      },
      'CallExpression, NewExpression'(node) {
        if (node.type === 'CallExpression') {
          checkModule(loaderArgument(node, isLoader));
          checkModule(loaderArgument(node, isBuiltin), true);
        }
        if (node.callee.type !== 'Identifier') return;
        const name = node.callee.name;
        check(node, name);
      },
      WhileStatement: loop,
      DoWhileStatement: loop,
      ForStatement: loop,
    };
  },
};
