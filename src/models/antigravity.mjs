export const isAntigravityTool = tool => tool === 'antigravity' || tool === 'agy';

export const parseAntigravityModel = selector => {
  const nativeId = selector?.replace(/^google\//i, '');
  const effort = nativeId && !nativeId.includes('/') ? nativeId.match(/-(low|medium|high|xhigh)$/i)?.[1] : null;
  return {
    nativeId,
    modelId: effort ? nativeId.slice(0, -effort.length - 1) : nativeId,
    effort: effort?.toLowerCase() ?? null,
  };
};
