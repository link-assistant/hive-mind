import console from 'node:console';
import { getModelInfoForComment } from '../src/models/index.mjs';
import { effectiveThinking } from '../src/lib/agents/effective-thinking.mjs';

const thinkingInfo = effectiveThinking({ tool: 'claude', think: 'high' });
const out = await getModelInfoForComment({
  requestedModel: 'opus',
  tool: 'claude',
  thinkingInfo,
});
console.log(out);
