/** Resolve issue-generation settings using the same boolean parser as /solve. */
import { getLinoYargsFactory } from '../cli/arguments.mjs';
import { SOLVE_OPTION_DEFINITIONS } from '../solve/config.mjs';
import { isReportDependenciesIssuesEnabled } from '../prompts/report-dependencies-issues.mjs';

export function resolveFixDependencyReporting(args) {
  const argv = getLinoYargsFactory()(args).option('report-dependencies-issues', SOLVE_OPTION_DEFINITIONS['report-dependencies-issues']).exitProcess(false).parseSync();
  return isReportDependenciesIssuesEnabled({ ...argv, updateAllDependencies: true });
}
