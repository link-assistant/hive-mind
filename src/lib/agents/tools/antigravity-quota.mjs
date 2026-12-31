export const fillQuotaReset = async (result, env, argv, antigravityPath) => {
  if (!result.limitReached || result.limitResetTime) return;
  const { getCachedAntigravityLimits } = await import('../../limits/index.mjs');
  const { usage } = await getCachedAntigravityLimits(argv.verbose, { env: { ...env, ANTIGRAVITY_PATH: antigravityPath } });
  result.limitResetTime =
    [usage?.currentSession, usage?.allModels]
      .filter(window => window?.percentage === 100 && window.resetsAt)
      .map(window => window.resetsAt)
      .sort()
      .at(-1) ?? null;
};
