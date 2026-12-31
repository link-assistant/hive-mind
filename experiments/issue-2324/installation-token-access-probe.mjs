import console from 'node:console';
import { URL } from 'node:url';
// Run with --experimental-vm-modules. Exercise the production access decisions
// without a network call or loading the solver's unrelated runtime dependencies.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const cases = [
  { token: 'ghs_fixture_installation', permissions: { admin: false, maintain: false, pull: false, push: false, triage: false } },
  { token: 'github_pat_fixture', permissions: { push: false, pull: true } },
  { token: 'ghp_fixture', permissions: { push: true } },
];
const results = [];
for (const fixture of cases) {
  const context = vm.createContext({ console, AbortSignal: globalThis.AbortSignal, process: { env: { GH_TOKEN: fixture.token } } });
  // command-stream's `$` is called as a tag or, with options (issue #4221's QUIET_PROBE), as `$(options)` returning a tag.
  const run = async () => ({ code: 0, stdout: JSON.stringify(fixture.permissions), stderr: '' });
  const dollar = (first, ...rest) => (Array.isArray(first) ? run(first, ...rest) : run);
  context.use = async () => ({ $: dollar });
  const log = async () => {};
  const ghCmdRetry = async fn => fn();
  const modules = new Map();
  const src = new URL('../../src/', import.meta.url);
  const fork = new URL('lib/github/repositories/fork-detection.mjs', src);
  const synthetic = (name, values) => {
    const module = new vm.SyntheticModule(
      Object.keys(values),
      function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      },
      { context }
    );
    modules.set(new URL(name, src).href, module);
  };
  synthetic('./lib/runtime/modules/use-m-bootstrap.mjs', { ensureUseM: async () => {} });
  synthetic('./lib/git-hosting/context.mjs', { currentHost: () => ({ name: 'github' }), repositoryUrl: (owner, repo) => 'https://github.com/' + owner + '/' + repo });
  synthetic('./lib/github/rate-limit.mjs', { wrapDollarWithGhRetry: dollar => dollar });
  synthetic('./lib.mjs', { log, ghCmdRetry });
  synthetic('./lib/github/index.mjs', { detectRepositoryVisibility: async () => ({ isPublic: true, visibility: 'public' }) });
  const link = async (name, referrer) => {
    const url = new URL(name, referrer.identifier);
    if (!modules.has(url.href)) modules.set(url.href, new vm.SourceTextModule(readFileSync(url, 'utf8'), { context, identifier: url.href }));
    const module = modules.get(url.href);
    if (module.status === 'unlinked') await module.link(link);
    if (module.status === 'linked') await module.evaluate();
    return module;
  };
  const forkModule = new vm.SourceTextModule(readFileSync(fork, 'utf8'), {
    identifier: fork.href,
    context,
    importModuleDynamically: link,
  });
  await forkModule.link(link);
  await forkModule.evaluate();
  const argv = { autoFork: true, fork: false };
  await forkModule.namespace.handleAutoForkOption({
    owner: 'fixture',
    repo: 'task',
    argv,
    safeExit: async () => {
      throw new Error('Unexpected exit');
    },
  });

  // Load the actual exported write-access function with the same command mock.
  const githubSource = readFileSync(new URL('../../src/lib/github/index.mjs', import.meta.url), 'utf8');
  const start = githubSource.indexOf('export const checkRepositoryWritePermission =');
  const end = githubSource.indexOf('\n/**', start);
  const writeModule = new vm.SourceTextModule(`import { repositoryUrl as hostingRepositoryUrl } from './lib/git-hosting/context.mjs';\nimport { log, ghCmdRetry } from './lib.mjs';\nimport { repositoryWriteAccess } from './lib/github/repositories/write-access.mjs';\nconst { $: rawDollar$ } = await use('command-stream');\nconst $ = rawDollar$;\nconst QUIET_PROBE = {};\nconst reportError = () => {};\nconst cleanErrorMessage = String;\n${githubSource.slice(start, end)}`, { context, identifier: src.href });
  await writeModule.link(link);
  await writeModule.evaluate();
  const canProceed = await writeModule.namespace.checkRepositoryWritePermission('fixture', 'task');
  results.push({ ...fixture, fork: argv.fork, canProceed });
}
console.log(JSON.stringify(results));
