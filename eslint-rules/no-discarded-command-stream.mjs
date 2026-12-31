// A successful command may have a machine-readable stdout payload. On failure
// keep both streams, including when a wrapper reports a second error (#4335).
function stream(node) {
  if (node.type === 'ChainExpression') return stream(node.expression);
  if (node.type === 'CallExpression') {
    if (node.callee.name === 'String' && node.arguments.length === 1) return stream(node.arguments[0]);
    if (node.callee.type === 'MemberExpression' && ['toString', 'trim', 'trimEnd', 'trimStart'].includes(node.callee.computed ? node.callee.property.value : node.callee.property.name)) return stream(node.callee.object);
  }
  if (node.type === 'ConditionalExpression' && node.alternate.value === '') return stream(node.consequent);
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return node.computed ? node.property.value : node.property.name;
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: { discarded: 'Choosing one stream hides command failures. Use commandOutput(result) for diagnostics, or read the specific payload directly.' },
  },
  create(context) {
    const check = (node, first, second) => {
      const left = stream(first);
      if (!['stderr', 'stdout'].includes(left)) return;
      const right = stream(second.type === 'ConditionalExpression' ? second.consequent : second);
      if (right !== (left === 'stderr' ? 'stdout' : 'stderr')) return;
      // Preserve the payload contract of explicit successful command results.
      const parent = node.parent.type === 'LogicalExpression' ? node.parent.parent : node.parent;
      if (parent.type === 'Property' && parent.key.name === 'output' && !parent.computed) {
        // Only the last write to success can prove the payload contract.
        const flag = parent.parent.properties.findLast(prop => prop.type === 'SpreadElement' || prop.computed || (prop.key.name ?? prop.key.value) === 'success');
        if (flag?.type === 'Property' && !flag.computed && flag.value.value === true) return;
      }
      context.report({ node, messageId: 'discarded' });
    };
    return {
      LogicalExpression(node) {
        if (['||', '??'].includes(node.operator)) check(node, node.left, node.right);
      },
      ConditionalExpression(node) {
        if (stream(node.test) === stream(node.consequent)) check(node, node.consequent, node.alternate);
      },
    };
  },
};
