#!/usr/bin/env node
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function checkSourceLayout(root, report = console) {
  let passed = true;
  function visit(directory) {
    if (!lstatSync(directory).isDirectory()) {
      report.error(`Expected a source directory at ${JSON.stringify(directory)}.`);
      passed = false;
      return;
    }
    let count = 0;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
        continue;
      }
      count++;
      if (!entry.isFile()) {
        report.error(`Expected a regular source file at ${JSON.stringify(file)}.`);
        passed = false;
      } else if (/\.lib\.[cm]?js$/u.test(entry.name)) {
        report.error(`${JSON.stringify(file)} uses a legacy library suffix. Use a feature folder and a plain filename.`);
        passed = false;
      }
    }
    if (count > 50) {
      report.error(`${JSON.stringify(directory)} contains ${count} files (maximum 50). Split the directory by feature.`);
      passed = false;
    } else if (count > 15) {
      report.warn(`${JSON.stringify(directory)} contains ${count} files. Consider grouping related files into subdirectories.`);
    }
  }
  visit(root);
  return passed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && !checkSourceLayout('src')) process.exitCode = 1;
