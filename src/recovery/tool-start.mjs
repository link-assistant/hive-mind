import { AsyncLocalStorage } from 'node:async_hooks';
// Confirmation comes from the backend stream, after the workspace and
// command preflight. A refused launch must never be described as running.
const launches = new AsyncLocalStorage();
export function withLaunchConfirmation(confirm, run) {
  return launches.run({ confirm }, run);
}
export function confirmToolStart() {
  const state = launches.getStore();
  if (!state?.confirm) return;
  const { confirm } = state;
  state.confirm = null;
  return confirm();
}
