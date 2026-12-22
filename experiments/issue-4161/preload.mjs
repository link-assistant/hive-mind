import process from 'node:process';
// Run the real solve entry point without downloading use-m or contacting a provider.
import https from 'node:https';
import { isBuiltin, syncBuiltinESMExports } from 'node:module';

globalThis.use = async specifier => {
  if (isBuiltin(specifier)) return import(specifier);
  if (specifier === 'command-stream' || specifier.startsWith('command-stream@') || specifier.startsWith('zx@')) return import('command-stream');
  if (specifier === 'getenv' || specifier.startsWith('getenv@')) return (name, fallback) => process.env[name] ?? fallback;
  if (specifier === 'links-notation' || specifier.startsWith('links-notation@')) {
    return {
      Parser: class {
        parse() {
          return [];
        }
      },
    };
  }
  throw new Error(`Unexpected use-m dependency: ${specifier}`);
};

globalThis.fetch = async url => {
  throw new Error(`Unexpected network request: ${url}`);
};

// Issue #4258: the vision-capability check reads models.dev through node:https, not fetch.
// Refuse it here too, so the fixture never depends on (or hangs on) the real network.
for (const method of ['get', 'request']) {
  const original = https[method];
  https[method] = function (url, ...rest) {
    if (String(url?.href ?? url?.hostname ?? url?.host ?? url).includes('models.dev')) throw new Error(`Unexpected network request: ${url?.href ?? url}`);
    return original.call(this, url, ...rest);
  };
}
syncBuiltinESMExports();
