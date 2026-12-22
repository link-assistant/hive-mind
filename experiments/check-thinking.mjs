import console from 'node:console';
import { effectiveThinking } from '../src/lib/agents/effective-thinking.mjs';
const cases = [{}, { think: 'high' }, { think: 'off' }, { thinkingBudget: 16000 }, { think: 'max' }, { thinkingBudget: 0 }, { think: 'low', maxThinkingBudget: 40000 }];
for (const c of cases) console.log(JSON.stringify(c), '=>', effectiveThinking({ tool: 'codex', model: 'astra', ...c }));
