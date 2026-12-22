/** Compare original and catalog-backed renderings without invoking any AI tools. */
import { historicalModule } from './issue-1422/historical-module.mjs';
import { writeFile, unlink } from 'node:fs/promises';
import './issue-3837-installed-dependencies.mjs';
import { initI18n } from '../src/lib/i18n/i18n.mjs';
await initI18n('en');
for (const backend of ['claude', 'codex']) {
  const source = historicalModule('eafc26398', `src/${backend}.prompts.lib.mjs`);
  const file = new URL(`./issue-3837-original-${backend}.mjs`, import.meta.url);
  await writeFile(file, source);
  try {
    const original = await import(file.href);
    const current = await import(`../src/lib/prompts/${backend}.mjs`);
    const params = { owner: 'example', repo: 'project', issueNumber: 1, prNumber: 2, branchName: 'issue-1', argv: {} };
    await writeFile(`/tmp/issue-3837-${backend}-original.txt`, original.buildSystemPrompt(params));
    await writeFile(`/tmp/issue-3837-${backend}-current.txt`, current.buildSystemPrompt(params));
  } finally {
    await unlink(file);
  }
}
