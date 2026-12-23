import { registerHooks } from 'node:module';

globalThis.use = name => {
  const packageName = name.replace(/@[^/]+$/, '');
  return import(packageName === 'zx' ? 'command-stream' : packageName);
};

const validation = new URL('../../src/lib/cli/solve/validation.mjs', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url !== validation) return nextLoad(url, context);
    const result = nextLoad(url, context);
    const source = result.source.toString().replace('export const performSystemChecks =', 'const realPerformSystemChecks =').concat(`
export const performSystemChecks = async (_disk, _skip, model, argv) => {
  console.log('SOLVE_MODELS ' + JSON.stringify([model, argv.planModel, argv.fallbackModel]));
  process.exit(0);
};
`);
    return { ...result, source };
  },
});
