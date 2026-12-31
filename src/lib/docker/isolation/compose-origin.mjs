import { lookup as lookupHost } from 'node:dns/promises';
const FORMAL_AI_COMPOSE_HOSTNAME = 'link-assistant-formal-ai';
/**
 * Resolve an outer Compose HTTP service before handing its origin to a nested
 * Docker daemon. The nested daemon has its own DNS namespace, but it can route
 * to the outer service's address through the parent container.
 *
 * HTTPS names are deliberately preserved for certificate verification.
 */
export async function resolveFormalAiIsolationEnv(env = process.env, { lookup = lookupHost } = {}) {
  const baseUrl = env.HIVE_MIND_FORMAL_AI_BASE_URL;
  if (!baseUrl) return env;
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return env;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== FORMAL_AI_COMPOSE_HOSTNAME) {
    return env;
  }
  try {
    const addresses = await lookup(parsed.hostname, { all: true, verbatim: true });
    const selected = addresses.find(candidate => candidate.family === 4) || addresses[0];
    if (!selected?.address) return env;
    const host = selected.family === 6 ? `[${selected.address}]` : selected.address;
    return {
      ...env,
      HIVE_MIND_FORMAL_AI_BASE_URL: `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ''}`,
    };
  } catch {
    // Keep the hostname for deployments whose nested DNS can resolve it.
    return env;
  }
}
