/** Follow local modules on the event loop. Worker entry URLs start separate graphs. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { parse, VisitorKeys } from 'espree';

function visit(node, fn) {
  if (!node) return;
  fn(node);
  for (const key of VisitorKeys[node.type] || []) {
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) visit(item, fn);
    else visit(child, fn);
  }
}

// Keep the module graph and the blocking-module rule on the same set of loaders.
// Propagate aliases after collecting bindings, including assignments in callbacks.
export function moduleLoaderPredicate(tree, { builtin = false } = {}) {
  const factories = new Set(builtin ? [] : ['createRequire']);
  const method = builtin ? 'getBuiltinModule' : 'require';
  const owner = builtin ? 'process' : 'module';
  const loaders = new Set(builtin ? [] : [method]);
  const edges = new Map();
  const property = node => (node.computed ? node.property.value : node.property.name);
  function bind(target, source) {
    if (!source) return;
    if (target.type === 'ObjectPattern') {
      for (const item of target.properties) {
        const key = item.key?.name ?? item.key?.value;
        if (!builtin && key === 'createRequire' && item.value.name) factories.add(item.value.name);
        if (key === method && item.value.name && source.name === owner) loaders.add(item.value.name);
      }
      return;
    }
    if (target.type !== 'Identifier') return;
    if (source.type === 'ConditionalExpression') {
      bind(target, source.consequent);
      bind(target, source.alternate);
      return;
    }
    if (source.type === 'CallExpression' && source.callee.type === 'MemberExpression') {
      if (property(source.callee) === 'bind') return bind(target, source.callee.object);
      if (!builtin && property(source.callee) === 'createRequire') loaders.add(target.name);
    }
    if (source.type === 'MemberExpression') {
      if (!builtin && property(source) === 'createRequire') factories.add(target.name);
      if (property(source) === method && source.object.name === owner) loaders.add(target.name);
    }
    const called = source.type === 'CallExpression';
    const name = called ? source.callee.name : source.name;
    if (!name) return;
    if (!edges.has(name)) edges.set(name, []);
    edges.get(name).push({ name: target.name, called });
  }
  visit(tree, node => {
    if (node.type === 'ImportSpecifier') {
      const imported = node.imported.name ?? node.imported.value;
      if (!builtin && imported === 'createRequire') factories.add(node.local.name);
      if (builtin && imported === method) loaders.add(node.local.name);
    }
    if (node.type === 'VariableDeclarator') bind(node.id, node.init);
    if (node.type === 'AssignmentExpression') bind(node.left, node.right);
  });
  // Set iteration also visits newly added names and terminates on cycles.
  for (const factory of factories) for (const edge of edges.get(factory) || []) (edge.called ? loaders : factories).add(edge.name);
  for (const loader of loaders) for (const edge of edges.get(loader) || []) if (!edge.called) loaders.add(edge.name);
  return callee => {
    if (callee.type === 'CallExpression' && callee.callee.type === 'MemberExpression' && property(callee.callee) === 'bind' && callee.arguments.length <= 1) callee = callee.callee.object;
    return loaders.has(callee.name) || (callee.type === 'MemberExpression' && callee.object.name === owner && property(callee) === method) || (!builtin && callee.type === 'CallExpression' && (factories.has(callee.callee.name) || (callee.callee.type === 'MemberExpression' && property(callee.callee) === 'createRequire')));
  };
}

// Resolve the same argument for graph traversal and blocking-module lint.
// Keep a dynamic argument intact so strict traversal can reject it.
export function loaderArgument({ callee, arguments: args }, isLoader) {
  if (isLoader(callee)) return args[0];
  if (callee.type !== 'MemberExpression') return;
  const method = callee.computed ? callee.property.value : callee.property.name;
  const first = list => (list?.type === 'ArrayExpression' ? list.elements[0] : list);
  if (method === 'apply' && callee.object.name === 'Reflect' && args[0] && isLoader(args[0])) return first(args[2]);
  if (!isLoader(callee.object)) return;
  if (method === 'apply') return first(args[1]);
  if (method === 'call' || method === 'bind') return args[1];
}

export function findRelativeSpecifiers(source, { filename = '', strict = false } = {}) {
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module' });
  const bindings = new Map();
  const isLoader = moduleLoaderPredicate(tree);
  visit(tree, node => {
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') bindings.set(node.left.name, null);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const name = node.id.name;
      bindings.set(name, bindings.has(name) ? null : node.init);
    }
  });
  function value(node, depth = 0) {
    if (!node || depth > 12) return;
    if (node.type === 'Literal') return node.value;
    if (node.type === 'Identifier') return value(bindings.get(node.name), depth + 1);
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const a = value(node.left, depth + 1),
        b = value(node.right, depth + 1);
      if (typeof a === 'string' && typeof b === 'string') return a + b;
    }
    if (node.type === 'TemplateLiteral') {
      let result = node.quasis[0].value.cooked;
      for (const [index, expression] of node.expressions.entries()) {
        const part = value(expression, depth + 1);
        if (typeof part !== 'string') return;
        result += part + node.quasis[index + 1].value.cooked;
      }
      return result;
    }
    if (node.type === 'NewExpression' && node.callee.name === 'URL') return value(node.arguments[0], depth + 1);
  }
  const found = new Set();
  function record(node) {
    if (node?.type === 'ConditionalExpression') {
      record(node.consequent);
      record(node.alternate);
      return;
    }
    const specifier = value(node);
    if (typeof specifier !== 'string') {
      // The package repairer imports an installed npm dependency with a cache buster.
      if (filename.endsWith('/src/lib/runtime/modules/use-with-retry.mjs') && node?.type === 'TemplateLiteral' && node.expressions[0]?.object?.callee?.name === 'pathToFileURL' && node.quasis[1]?.value.cooked === '?use-m-retry=') return;
      if (strict) throw new Error('Unresolved bot module in ' + filename + ': ' + source.slice(node.start, node.end));
      return;
    }
    if (/^\.{1,2}\//.test(specifier)) found.add(specifier.split(/[?#]/)[0]);
    else if (strict && /^(?:file:|\/|#)/.test(specifier)) throw new Error('Use a relative bot module path in ' + filename);
  }
  visit(tree, node => {
    if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'ImportExpression'].includes(node.type) && node.source) record(node.source);
    if (node.type === 'CallExpression') {
      const argument = loaderArgument(node, isLoader);
      if (argument) record(argument);
    }
  });
  return [...found];
}

export function computeImportClosure(entryFile, { rootDir = process.cwd(), readSource = defaultReadSource, strict = false } = {}) {
  const seen = new Set();
  const queue = [entryFile].flat().map(file => resolve(file));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    const source = readSource(file);
    if (source === null) {
      if (strict) throw new Error('Missing bot module ' + file);
      continue;
    }
    seen.add(file);
    for (const specifier of findRelativeSpecifiers(source, { filename: file, strict })) {
      const target = resolve(dirname(file), specifier);
      if (!seen.has(target)) {
        if (!strict || existsSync(target)) queue.push(target);
        else queue.push([target + '.js', target + '.cjs', target + '.mjs', resolve(target, 'index.js')].find(candidate => existsSync(candidate)) || target);
      }
    }
  }
  return [...seen].map(file => relative(rootDir, file).replaceAll('\\', '/')).sort();
}

function defaultReadSource(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

export function botProcessFiles(rootDir) {
  const dir = resolve(rootDir, 'src/cli');
  const entries = readdirSync(dir).filter(name => /(?:-bot|telegram-intake)\.[cm]?js$/.test(name));
  for (const name of ['telegram-bot.mjs', 'telegram-intake.mjs', 'x-bot.mjs']) {
    if (!entries.includes(name)) throw new Error('Missing bot entry ' + name);
  }
  return computeImportClosure(
    entries.map(name => resolve(dir, name)),
    { rootDir, strict: true }
  );
}
