// Node runs after hooks in registration order. Settle private stores before
// deleting their enclosing test home, even when an assertion interrupted setup.
const pending = new WeakMap();
export function cleanup(t, fn) {
  if (!pending.has(t)) {
    const stack = new globalThis.AsyncDisposableStack();
    pending.set(t, stack);
    t.after(() => stack.disposeAsync());
  }
  pending.get(t).defer(fn);
}
