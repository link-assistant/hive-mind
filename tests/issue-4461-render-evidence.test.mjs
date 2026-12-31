/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SALES_SCRIPT_ASSET_DIR, buildSalesScriptSvg, readPngSize } from '../scripts/lib/sales-script-diagram.mjs';

test('a partial screenshot cannot prove success even with both dimensions present', async () => {
  const png = await readFile(join(SALES_SCRIPT_ASSET_DIR, 'sales-script.en.png'));
  for (const bytes of [0, 23, 24, png.length - 1]) assert.throws(() => readPngSize(png.subarray(0, bytes)), /PNG/);
  assert.throws(() => buildSalesScriptSvg('unknown'), /Unsupported/);
});

test('a renderer with missing fonts or empty measurements leaves the previous output intact', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'render evidence-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const output = join(cwd, SALES_SCRIPT_ASSET_DIR);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'manifest.json'), 'original');
  const binary = join(cwd, 'browser');
  await writeFile(
    binary,
    `#!/bin/sh
echo '<pre id="fit-result">{"problems":[],"measured":[]}</pre>'`,
    { mode: 0o700 }
  );
  await writeFile(join(cwd, 'fc-list'), '#!/bin/sh\necho "$FONT"\n', { mode: 0o700 });
  for (const FONT of ['', 'fixture']) {
    await assert.rejects(promisify(execFile)(process.execPath, [resolve('scripts/render-sales-script-diagrams.mjs')], { cwd, env: { PATH: cwd, CHROME_BIN: binary, FONT } }), error => error.code === 1 && (FONT ? /measure/i : /font/i).test(error.stderr));
    assert.deepEqual(await readdir(output), ['manifest.json']);
    assert.equal(await readFile(join(output, 'manifest.json'), 'utf8'), 'original');
  }
});
