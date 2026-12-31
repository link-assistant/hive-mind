import { assertGeminiStorageSupported, verifyNativeGeminiCommand } from '../native/native-gemini-command.mjs';
import { nativeGeminiStorageRefusal as refused } from './canonical-storage.mjs';
import { isRouterAuthGuardRequired } from '../../router/auth-guard.mjs';

export async function admitNativeGeminiStorage({ env = process.env, command = 'gemini', expected, useRouter = false } = {}) {
  if (expected) throw refused();
  if (useRouter || isRouterAuthGuardRequired(env)) return null;
  assertGeminiStorageSupported(env);
  if (env.HIVE_MIND_IMAGE_NATIVE_BIN) await verifyNativeGeminiCommand({ command, searchPath: env.PATH, env });
  return null;
}
