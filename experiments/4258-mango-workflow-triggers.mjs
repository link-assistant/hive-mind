// Issue #4258: replay the YAML trigger analysis on the workflow files of the production case
// (G-Ivan-A/mango_ba_prompts PR #520, saved in dev/log/issues/4258/pulls/4259/).
// Usage: node experiments/4258-mango-workflow-triggers.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWorkflowFiles } from '../src/ci-state/lib/workflow-triggers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dev', 'log', 'issues', '4258', 'pulls', '4259', 'github', 'mango_ba_prompts');
const files = ['github-pages.yml', 'kb.yml', 'validate.yml'].map(name => ({ name, content: readFileSync(join(root, 'workflows', name), 'utf8') }));
const changedFiles = readFileSync(join(root, 'pr-520-files.txt'), 'utf8').split('\n').filter(Boolean);
const result = analyzeWorkflowFiles(files, { baseRef: 'main', headRef: 'issue-518-c960dcf3871c', isFork: false, changedFiles });
console.log(JSON.stringify(result, null, 2));
