import console from 'node:console';
import { getModelInfoForComment } from '../src/models/index.mjs';
import { effectiveThinking } from '../src/effective-thinking.lib.mjs';

const thinkingInfo = effectiveThinking({ tool: 'claude', think: 'high' });
const out = await getModelInfoForComment({
  requestedModel: 'opus',
  tool: 'claude',
  thinkingInfo,
});
console.log(out);
