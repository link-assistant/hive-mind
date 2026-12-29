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

export function findRelativeSpecifiers(source, { filename = '', strict = false } = {}) {
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module' });
  const bindings = new Map();
  const requires = new Set(['require']);
  visit(tree, node => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const name = node.id.name;
      bindings.set(name, bindings.has(name) ? null : node.init);
      if (requires.has(node.init.name) || node.init.callee?.name === 'createRequire') requires.add(name);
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
    if (node.type === 'CallExpression' && requires.has(node.callee.name) && node.arguments.length) record(node.arguments[0]);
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
