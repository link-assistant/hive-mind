/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { applyAutoLanguageToArgv, detectWordLanguage } from '../src/lib/i18n/auto-language.mjs';

test('failed detection retains the configured language and omits provider secrets', async () => {
  const fail = () => {
    throw new Error('private detail');
  };
  assert.equal(detectWordLanguage('слово', fail), 'ru');
  const data = { number: 2, title: 'English language', body: 'This is English.' };
  for (const ghIssueView of [fail, () => ({ code: 0, data, signal: 'SIGTERM' }), () => ({ code: 0, data: { ...data, number: 1 } })]) {
    const argv = { autoLanguage: true, workLanguage: 'ru' };
    const messages = [];
    const result = await applyAutoLanguageToArgv({ argv, githubLib: { ghIssueView }, number: 2, isIssueUrl: true, log: msg => messages.push(msg) });
    assert.equal(result, null);
    assert.equal(argv.workLanguage, 'ru');
    assert.match(messages.join(''), /ru\b/);
    assert.doesNotMatch(messages.join(''), /English|private detail/);
  }
});
test('failed catalogue preload is reported once and a later read can recover', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './locale-catalogs.mjs' && context.parentURL.endsWith('i18n.mjs?retry')) {
        const source = "let calls=0;export async function loadLocaleTree(){if(++calls<=4)throw new Error('private path');return {en:{hello:'hello'}}}";
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const warn = t.mock.method(console, 'warn', () => {});
  const { loadTranslations } = await import('../src/lib/i18n/i18n.mjs?retry');
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(''), /private path/);
  assert.equal((await loadTranslations('en')).hello, 'hello');
});
