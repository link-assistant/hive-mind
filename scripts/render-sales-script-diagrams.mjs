#!/usr/bin/env node

/**
 * Writes the localized sales-script flowcharts (issue #4236) to docs/assets/sales-script:
 *   sales-script.<lang>.svg  1200 × 1200 vector generated from scripts/lib/sales-script-diagram.mjs
 *   sales-script.<lang>.png  2400 × 2400 render of that SVG made with headless Chrome
 *   manifest.json            SHA-256 of every SVG and the PNG rendered from it
 *
 * Before taking the screenshots it measures every label in Chrome and fails if a
 * translation leaves its box or column, or if the fonts each language needs are missing.
 *
 * Usage:
 *   node scripts/render-sales-script-diagrams.mjs            # write SVG, PNG and manifest
 *   node scripts/render-sales-script-diagrams.mjs --svg-only # only rewrite the SVG files
 *
 * Environment variables:
 *   CHROME_BIN   Chrome or Chromium executable (default: first of google-chrome, chromium, chromium-browser on PATH)
 *   SALES_SCRIPT_DEBUG=1  print every measured label
 *
 * Fonts (install them, or place them in ~/.local/share/fonts and run fc-cache):
 *   DejaVu Sans, Noto Sans SC and Noto Sans Devanagari.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { SALES_SCRIPT_ASSET_DIR, SALES_SCRIPT_LANGUAGES, SALES_SCRIPT_PNG_SCALE, SALES_SCRIPT_SIZE, buildSalesScriptSvg, readPngSize, salesScriptAssetName } from './lib/sales-script-diagram.mjs';

const REQUIRED_FONTS = {
  en: ['DejaVu Sans'],
  ru: ['DejaVu Sans'],
  zh: ['Noto Sans SC'],
  hi: ['Noto Sans Devanagari', 'DejaVu Sans'],
};
const BOX_PADDING = 12;
const debug = process.env.SALES_SCRIPT_DEBUG === '1';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const candidate of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      execFileSync('which', [candidate], { timeout: 5000, stdio: 'ignore' });
      return candidate;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
  }
  throw new Error('Chrome or Chromium not found; set CHROME_BIN');
}

function assertFonts(language) {
  for (const family of REQUIRED_FONTS[language]) {
    const found = execFileSync('fc-list', [`:family=${family}`, 'family'], { timeout: 10000, encoding: 'utf8' }).trim();
    if (!found) throw new Error(`Font "${family}" is required to render the ${language} sales script`);
  }
}

function chrome(binary, args) {
  return execFileSync(binary, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--mute-audio', ...args], { timeout: 60000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

const page = (svg, script = '') => `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden}svg{display:block}</style></head><body>${svg}${script}</body></html>`;

// Runs in the page: compares each marked label's box with the area it must stay in.
const MEASURE_SCRIPT = `<script>
const problems = [], measured = [];
for (const node of document.querySelectorAll('text[data-fit]')) {
  const b = node.getBBox();
  const [kind, ...n] = node.dataset.fit.split(':').map((v, i) => i === 0 ? v : Number(v));
  const entry = { text: node.textContent, left: +b.x.toFixed(1), right: +(b.x + b.width).toFixed(1), top: +b.y.toFixed(1), bottom: +(b.y + b.height).toFixed(1) };
  measured.push(entry);
  if (kind === 'box') {
    const [x, y, width] = n;
    if (entry.left < x + ${BOX_PADDING} || entry.right > x + width - ${BOX_PADDING}) problems.push({ ...entry, reason: 'wider than its box' });
    if (entry.top < y + 2 || entry.bottom > y + 78) problems.push({ ...entry, reason: 'taller than its box' });
  } else if (kind === 'line') {
    const [x, maxX] = n;
    if (entry.left < x - 1 || entry.right > maxX) problems.push({ ...entry, reason: 'runs past ' + maxX });
  }
}
const out = document.createElement('pre');
out.id = 'fit-result';
out.textContent = JSON.stringify({ problems, measured });
document.body.appendChild(out);
</script>`;

function measure(binary, workDir, language) {
  const file = path.join(workDir, `measure.${language}.html`);
  const svg = buildSalesScriptSvg(language, { fitMarkers: true });
  writeFileSync(file, page(svg, MEASURE_SCRIPT));
  const dom = chrome(binary, ['--virtual-time-budget=3000', '--dump-dom', pathToFileURL(file).href]);
  const match = dom.match(/<pre id="fit-result">([\s\S]*?)<\/pre>/);
  if (!match) throw new Error(`Could not measure the ${language} sales script`);
  const decoded = match[1]
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const result = JSON.parse(decoded);
  const expected = svg.match(/ data-fit="/g)?.length;
  if (!expected || !Array.isArray(result?.problems) || !Array.isArray(result.measured) || result.measured.length !== expected || result.measured.some(label => !label?.text || ![label.left, label.right, label.top, label.bottom].every(Number.isFinite) || label.right <= label.left || label.bottom <= label.top)) {
    throw new Error(`Incomplete measurements for the ${language} sales script`);
  }
  return result;
}

function screenshot(binary, workDir, language, svg, target) {
  const file = path.join(workDir, `render.${language}.html`);
  writeFileSync(file, page(svg));
  chrome(binary, ['--virtual-time-budget=3000', `--window-size=${SALES_SCRIPT_SIZE},${SALES_SCRIPT_SIZE}`, `--force-device-scale-factor=${SALES_SCRIPT_PNG_SCALE}`, `--screenshot=${target}`, pathToFileURL(file).href]);
  const { width, height } = readPngSize(readFileSync(target));
  const expected = SALES_SCRIPT_SIZE * SALES_SCRIPT_PNG_SCALE;
  if (width !== expected || height !== expected) throw new Error(`${target} is ${width} × ${height}, expected ${expected} × ${expected}`);
}

function main() {
  const svgOnly = process.argv.includes('--svg-only');
  const outDir = path.resolve(SALES_SCRIPT_ASSET_DIR);
  const manifest = { generator: 'scripts/render-sales-script-diagrams.mjs', languages: {} };
  const binary = svgOnly ? null : findChrome();
  mkdirSync(outDir, { recursive: true });
  const workDir = mkdtempSync(path.join(outDir, '.render-'));
  const files = [];
  try {
    for (const language of SALES_SCRIPT_LANGUAGES) {
      const svg = buildSalesScriptSvg(language);
      const svgFile = salesScriptAssetName(language, 'svg');
      writeFileSync(path.join(workDir, svgFile), svg);
      files.push(svgFile);
      if (svgOnly) continue;

      assertFonts(language);
      const { problems, measured } = measure(binary, workDir, language);
      if (debug) console.log(JSON.stringify(measured, null, 2));
      if (problems.length) {
        throw new Error(`The ${language} sales script does not fit:\n${problems.map(p => `  "${p.text}" ${p.reason} (${p.left}–${p.right}, ${p.top}–${p.bottom})`).join('\n')}`);
      }
      console.log(`checked ${measured.length} ${language} labels: all fit`);

      const pngFile = salesScriptAssetName(language, 'png');
      const pngPath = path.join(workDir, pngFile);
      screenshot(binary, workDir, language, svg, pngPath);
      files.push(pngFile);
      manifest.languages[language] = { svgSha256: sha256(Buffer.from(svg)), pngSha256: sha256(readFileSync(pngPath)) };
    }
    if (!svgOnly) {
      writeFileSync(path.join(workDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      files.push('manifest.json');
    }

    // Keep the published set intact until every label and screenshot has passed.
    for (const file of files) {
      const target = path.join(outDir, file);
      renameSync(path.join(workDir, file), target);
      console.log(`wrote ${path.relative(process.cwd(), target)}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
