#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { runStrict } from './run-command.mjs';

/**
 * Detect which CI tools are configured in the project
 * @param {string} workDir - Working directory
 * @returns {Promise<Object>} Detected CI tools and their configs
 */
export async function detectCITools(workDir) {
  const tools = {
    python: {
      ruff: false,
      mypy: false,
      pytest: false,
      nox: false,
      black: false,
      flake8: false,
    },
    javascript: {
      eslint: false,
      prettier: false,
      jest: false,
      vitest: false,
    },
    rust: {
      rustfmt: false,
      clippy: false,
      cargoTest: false,
    },
    general: {
      preCommit: false,
    },
  };

  tools.errors = [];
  async function probe(name, inspect) {
    const file = path.join(workDir, name);
    try {
      if (inspect) inspect(await fs.readFile(file, 'utf8'));
      else if (!(await fs.stat(file)).isFile()) throw new Error('Expected a file');
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') tools.errors.push(`${name} (${error.code || 'invalid configuration'})`);
      return false;
    }
  }
  for (const [tool, file] of Object.entries({ ruff: 'ruff.toml', mypy: 'mypy.ini', nox: 'noxfile.py', flake8: '.flake8' })) tools.python[tool] = await probe(file);
  await probe('pyproject.toml', text => {
    for (const [, tool] of text.matchAll(/^\s*\[tool\.(ruff|mypy|black|pytest)(?:\.|\])/gm)) tools.python[tool] = true;
  });
  await probe('package.json', text => {
    const pkg = JSON.parse(text);
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('Invalid package');
    for (const tool of Object.keys(tools.javascript)) tools.javascript[tool] = Boolean(pkg.devDependencies?.[tool] || pkg.dependencies?.[tool]);
  });
  if (await probe('Cargo.toml')) tools.rust = { rustfmt: true, clippy: true, cargoTest: true };
  tools.general.preCommit = await probe('.pre-commit-config.yaml');

  return tools;
}

/**
 * Run local CI checks
 * @param {string} workDir - Working directory
 * @param {Object} tools - Detected CI tools from detectCITools()
 * @param {Object} options - Options for running checks
 * @returns {Promise<Object>} Results of CI checks
 */
export async function runLocalCIChecks(workDir, tools, options = {}) {
  const errors = [...(tools.errors ?? [])];
  const checks = [];
  // Only fixed commands below supply argv. Keep the project directory opaque.
  async function check(command, name) {
    const [bin, ...args] = command.split(' ');
    try {
      const result = await runStrict(bin, args, { cwd: workDir, runner: options.runner, stream: Boolean(options.verbose) });
      checks.push({ name, command, success: true, output: result.stdout ?? '', error: '' });
    } catch (error) {
      checks.push({ name, command, success: false, output: error.stdout ?? '', error: error.stderr || error.diagnostic || error.message });
    }
  }
  if (tools.python.ruff) await check('ruff check .', 'Ruff linting');
  if (tools.python.mypy) await check('mypy .', 'MyPy type checking');
  if (tools.python.black) await check('black --check .', 'Black formatting');
  if (tools.python.flake8) await check('flake8 .', 'Flake8 linting');
  if (tools.javascript.eslint) await check('npm run lint', 'ESLint');
  if (tools.javascript.prettier) await check('npm run format:check', 'Prettier');
  if (tools.rust.rustfmt) await check('cargo fmt -- --check', 'Rustfmt');
  if (tools.rust.clippy) await check('cargo clippy -- -D warnings', 'Clippy');
  if (options.runTests) {
    if (tools.python.pytest) await check('pytest', 'Pytest');
    if (tools.python.nox) await check('nox', 'Nox');
    if (tools.javascript.jest || tools.javascript.vitest) await check('npm test', tools.javascript.jest ? 'Jest' : 'Vitest');
    if (tools.rust.cargoTest) await check('cargo test', 'Cargo test');
  }
  if (tools.general?.preCommit && options.runPreCommit) await check('pre-commit run --all-files', 'Pre-commit');
  return { checks, errors, success: checks.length > 0 && errors.length === 0 && checks.every(c => c.success) };
}

/**
 * Generate a summary report of CI check results
 * @param {Object} results - Results from runLocalCIChecks()
 * @returns {string} Formatted summary report
 */
export function generateCICheckReport(results) {
  const lines = [];

  lines.push('\n=== Local CI Checks Summary ===\n');

  for (const error of results.errors ?? []) lines.push(`Discovery failed for ${error}`);
  if (results.checks.length === 0) {
    lines.push('No CI checks were run.');
    return lines.join('\n');
  }

  const passed = results.checks.filter(c => c.success).length;
  const failed = results.checks.filter(c => !c.success).length;

  lines.push(`Total checks: ${results.checks.length}`);
  lines.push(`Passed: ${passed}`);
  lines.push(`Failed: ${failed}`);
  lines.push('');

  if (failed > 0) {
    lines.push('Failed checks:');
    results.checks
      .filter(c => !c.success)
      .forEach(check => {
        lines.push(`  ❌ ${check.name}`);
        if (check.error || check.output) {
          lines.push(`     ${(check.error || check.output).split('\n')[0]}`);
        }
      });
  }

  if (results.success) {
    lines.push('\n✅ Selected local checks passed.');
  } else {
    lines.push('\n❌ Some CI checks failed. Please fix the issues before committing.');
  }

  return lines.join('\n');
}
