/** Compatibility for synchronous diagnostics called by standalone CLI commands. */
import fs from 'node:fs';
import { assembleResourceSnapshot, readCgroupMemory as parseCgroup, detectExecutionContext as detect } from './resource-sampling.mjs';
export * from './resource-sampling.mjs';

export function captureResourceSnapshot(options = {}) {
  const { fsImpl = fs } = options;
  return assembleResourceSnapshot({ ...options, fsImpl: { readMetric: fsImpl.readFileSync?.bind(fsImpl), diskStats: fsImpl.statfsSync?.bind(fsImpl) } });
}
export function readCgroupMemory(readFileSync = fs.readFileSync, platform = process.platform) {
  return parseCgroup(readFileSync, platform);
}
export function detectExecutionContext({ existsSync = fs.existsSync, readFileSync = fs.readFileSync, ...options } = {}) {
  return detect({ ...options, hasIndicator: existsSync, readMetric: readFileSync });
}
