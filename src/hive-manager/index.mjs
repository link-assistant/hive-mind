export { HiveManagerError } from './lib/error.mjs';
export { collectTaskEvidence, groupTaskFailures, groupTaskFailuresBySignature, inspectTaskWindow, inspectTasks } from './task/lib/inspection.mjs';
export { classifyTaskFailure } from '../lib/cli/tasks/failure-signature.mjs';
export { previewTaskRecordRepair } from './task/lib/record-repair.mjs';
export { applyAutoFix, getAutoFixStatus, previewAutoFix } from './auto-fix/index.mjs';
export { applyIncidentBatch, planIncidentBatch } from './task/lib/incident-batch.mjs';
export { runHiveManager } from './lib/command.mjs';
